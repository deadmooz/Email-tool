import amqp from "amqplib";
import type { Bus } from "./bus";
import { sleep } from "./util";

/**
 * Topology is loaded from definitions (scripts/init-broker.ts); services have no configure rights.
 * A lost connection ends the process and the container restarts; outbox, inbox and durable queues make that safe.
 */
export async function connectRabbit(
  url: string,
  onLost: () => void,
): Promise<Bus & { stopConsuming(): Promise<void>; close(): Promise<void> }> {
  const connection = await amqp.connect(url);
  let closing = false;
  let reported = false;
  const lost = () => {
    if (closing || reported) return;
    reported = true;
    onLost();
  };
  connection.on("error", () => {});
  connection.on("close", lost);
  const publisher = await connection.createConfirmChannel();
  publisher.on("error", () => {});
  publisher.on("close", lost);
  const returned = new Set<string>();
  publisher.on("return", (message) => returned.add(String(message.properties.messageId)));
  const consumer = await connection.createChannel();
  consumer.on("error", () => {});
  consumer.on("close", lost);
  await consumer.prefetch(5);
  let sequence = 0;
  const consumerTags: string[] = [];

  return {
    async publish(exchange, routingKey, body) {
      sequence += 1;
      const messageId = `${process.pid}-${sequence}`;
      await new Promise<void>((resolve, reject) => {
        publisher.publish(
          exchange,
          routingKey,
          Buffer.from(body),
          { persistent: true, mandatory: true, contentType: "application/json", messageId },
          (error) => (error ? reject(new Error("publish not confirmed")) : resolve()),
        );
      });
      // The broker sends basic.return before the confirm for an unroutable mandatory message.
      if (returned.delete(messageId)) throw new Error("unroutable message");
    },
    async consume(queue, handler) {
      const subscription = await consumer.consume(queue, (message) => {
        if (!message) {
          lost();
          return;
        }
        handler(message.content.toString("utf8"))
          .then(() => consumer.ack(message))
          .catch(async () => {
            await sleep(2000);
            consumer.nack(message, false, true);
          })
          // On a closed channel ack and nack throw; the broker redelivers the message by itself.
          .catch(() => {});
      });
      consumerTags.push(subscription.consumerTag);
    },
    async stopConsuming() {
      await Promise.all(consumerTags.map((tag) => consumer.cancel(tag).catch(() => {})));
    },
    async close() {
      closing = true;
      await connection.close();
    },
  };
}
