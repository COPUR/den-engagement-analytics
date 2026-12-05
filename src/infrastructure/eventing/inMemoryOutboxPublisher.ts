import type { OutboxPublisherPort } from "../../application/ports.js";
import type { OutboxEventRecord } from "../../domain/types.js";

export class RecordingOutboxPublisher implements OutboxPublisherPort {
  readonly published: OutboxEventRecord[] = [];

  async publish(event: OutboxEventRecord): Promise<void> {
    this.published.push(structuredClone(event));
  }
}
