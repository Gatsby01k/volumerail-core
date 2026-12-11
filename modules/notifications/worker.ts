// The notifications worker (0019): claims due deliveries of its tenant, sends each signed body to its
// channel's endpoint through a transport, and reports each attempt's outcome to the kernel. It runs as the
// tenant's reconciliation login, after the foundation's "reconciliation/notifications worker".
//
// Delivery is at least once. A worker that dies after sending and before reporting loses its lease; the
// next claim sends the same body again, and the receiver drops the event ID it has seen. Nothing here
// touches money, and a report says only the status and a short error class: never a response body or a
// transport message, which may carry what the endpoint returned.
//
// After a recovery the claim is refused (VR423) until two people have resumed the tenant (0033). Nothing is
// lost: the deliveries stay pending, and the worker claims them when it asks again after the resume.
//
// P0 has no transport of its own. The one a deployment provides must resolve the endpoint's host itself,
// refuse private and reserved addresses at connect time, follow no redirect and use its own egress (threat
// model: "Private/link-local address rejection including redirects/DNS rebinding; separate egress").

import { KernelError, OutcomeUnknownError, type Kernel } from '../finance/kernel.ts';
import { signatureHeader, type SigningKey } from './signature.ts';

/** One delivery as claim_notifications returns it. */
export interface Claimed {
  delivery_id: string;
  attempt: number;
  lease_token: string;
  lease_until: string;
  channel_id: string;
  endpoint: string;
  signing_key_ids: string[];
  event_id: string;
  /** Database time of the claim, in seconds: the delivery time that the signature covers. */
  signed_at: number;
  /** The exact body to send and sign. */
  body: string;
}

export interface Outgoing {
  endpoint: string;
  headers: Record<string, string>;
  body: string;
}

export interface Transport {
  /** Send one request; resolve with the response status, or reject if no response came. */
  send(request: Outgoing): Promise<{ status: number }>;
}

export interface Sent {
  delivery_id: string;
  attempt: number;
  outcome: 'DELIVERED' | 'FAILED';
  /** The delivery's state after the report, or UNREPORTED if the report did not commit. */
  state: 'PENDING' | 'DELIVERED' | 'DEAD' | 'UNREPORTED';
}

export interface DeliverOptions {
  /** Deliveries per claim, 1-100. Default 10. */
  limit?: number;
  /** How long a claim holds its deliveries, 1-3600 seconds. Default 60. */
  leaseSeconds?: number;
}

/** The request for one claimed delivery, signed with the channel's keys that `keys` holds. */
export function request(c: Claimed, keys: ReadonlyMap<string, string | Buffer>): Outgoing | null {
  const held: SigningKey[] = c.signing_key_ids.filter((id) => keys.has(id)).map((id) => [id, keys.get(id)!]);
  if (held.length === 0) return null;
  return {
    endpoint: c.endpoint,
    body: c.body,
    headers: {
      'content-type': 'application/json',
      'vr-event-id': c.event_id,
      'vr-delivery-id': c.delivery_id,
      'vr-attempt': String(c.attempt),
      'vr-signature': signatureHeader(c.body, c.signed_at, held),
    },
  };
}

/** Claim once, send what was claimed, and report every attempt. */
export async function deliverOnce(k: Kernel, transport: Transport, keys: ReadonlyMap<string, string | Buffer>,
                                  options: DeliverOptions = {}): Promise<Sent[]> {
  const claimed = await k.call<Claimed[]>('claim_notifications', [options.limit ?? 10, options.leaseSeconds ?? 60]);
  const sent: Sent[] = [];
  for (const c of claimed) {
    let status: number | null = null;
    let error: string | null = null;
    const r = request(c, keys);
    if (!r) {
      error = 'no signing key of this channel is held';
    } else {
      try {
        const answer = (await transport.send(r)).status;
        if (Number.isInteger(answer) && answer >= 100 && answer <= 599) {
          status = answer;
          if (answer < 200 || answer > 299) error = `status ${answer}`;
        } else {
          error = 'invalid status';
        }
      } catch {
        error = 'no response';
      }
    }
    const delivered = error === null;
    try {
      const reported = await k.call<{ state: Sent['state'] }>('report_notification',
        [c.delivery_id, c.lease_token, delivered, status, error]);
      sent.push({ delivery_id: c.delivery_id, attempt: c.attempt, outcome: delivered ? 'DELIVERED' : 'FAILED',
                  state: reported.state });
    } catch (err) {
      // The lease runs out and the next claim tries again: at least once.
      if (!(err instanceof KernelError || err instanceof OutcomeUnknownError)) throw err;
      sent.push({ delivery_id: c.delivery_id, attempt: c.attempt, outcome: delivered ? 'DELIVERED' : 'FAILED',
                  state: 'UNREPORTED' });
    }
  }
  return sent;
}
