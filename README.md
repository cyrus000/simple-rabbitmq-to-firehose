# simple-rabbitmq-to-firehose

Consume messages from RabbitMQ and write them in batches to an Amazon Data Firehose delivery stream.

The package is a CommonJS module for Node.js 20 and newer. It uses `amqplib` for RabbitMQ and AWS SDK for JavaScript v3 for Firehose.

## Requirements

- Node.js 20+
- RabbitMQ and a queue that the application can consume
- An existing Amazon Data Firehose delivery stream
- AWS credentials with permission to call `firehose:PutRecordBatch` and access to the stream's AWS region

The AWS SDK uses its standard credential provider chain. For example, credentials can come from an EC2 instance role, environment variables, or the shared AWS credentials file.

## Install

```sh
npm install simple-rabbitmq-to-firehose
```

## Usage

```js
const Stream = require('simple-rabbitmq-to-firehose');

const stream = new Stream();

stream.on('error', (err) => {
  // Send errors to your logger/monitoring system.
  console.error('RabbitMQ-to-Firehose error:', err);
});

stream.createStream({
  rmq: {
    // Either provide a URL...
    url: process.env.AMQP_URL,
    // ...or use host/login/password/vhost/port instead.
    queue: 'events',
    bindings: [
      { exchange: 'events', routingKey: '#' }
    ],
    queueOptions: {
      durable: true
    },
    connectionTimeout: 10000,
    subscriptionOptions: {
      ack: true,
      prefetchCount: 500
    }
  },
  firehose: {
    deliveryStreamName: 'events',
    region: 'us-east-1',
    maxBatchSize: 400,
    interval: 300000
  },
  stream: {
    stripNewLine: true,
    delimiter: '\n'
  }
});

// On orderly shutdown, wait for RabbitMQ and Firehose resources to close.
// await stream.close();
```

When connecting with individual settings rather than `url`, the RabbitMQ connection options are:

```js
rmq: {
  host: 'localhost',
  port: 5672,
  login: 'guest',
  password: 'guest',
  vhost: '/',
  queue: 'events',
  bindings: []
}
```

Use an `amqp://` or `amqps://` URL for URL-based connections. URL credentials and virtual-host characters must be URL-encoded as required by AMQP URLs.

## Configuration

### `rmq` (required)

| Option | Description |
| --- | --- |
| `url` | AMQP connection URL. If provided, it takes precedence over the individual connection fields. |
| `host` | Broker hostname. Defaults to `localhost`. |
| `port` | Broker port. Defaults to `5672`. |
| `login` / `password` | Broker credentials. Default to `guest` / `guest`. |
| `vhost` | Virtual host. Defaults to `/`. |
| `connectionTimeout` | Optional connection timeout in milliseconds. |
| `queue` | Queue name to assert and consume. |
| `queueOptions` | Options passed to `channel.assertQueue`, e.g. `durable`, `autoDelete`, and `arguments`. |
| `bindings` | Optional list of existing exchanges and routing keys to bind to this queue. |
| `subscriptionOptions.ack` | When `true`, manually acknowledge each message only after its Firehose write succeeds. Defaults to `false`. |
| `subscriptionOptions.prefetchCount` | Optional RabbitMQ prefetch count, passed to `channel.prefetch`. Set this high enough for the desired batch size when acknowledgements are enabled. |

The configured exchanges must already exist. Queue durability and auto-delete settings must be consistent with the queue's existing broker declaration.

### `firehose` (required)

| Option | Description |
| --- | --- |
| `deliveryStreamName` | Name of the existing Data Firehose delivery stream. |
| `region` | AWS region containing the delivery stream. |
| `apiVersion` | Optional Firehose API version; defaults to `2015-08-04`. |
| `maxBatchSize` | Optional record count at which to flush. Firehose accepts at most 500 records per batch. |
| `interval` | Optional flush interval in milliseconds. |

Firehose limits each record to 1,000,000 bytes and each batch to 4,000,000 bytes. Oversized individual records emit an error and are not sent. Batches flush when they reach the configured count, Firehose's record limit, the byte limit, or the configured interval. Empty batches are not sent.

### `stream` (optional)

| Option | Description |
| --- | --- |
| `stripNewLine` | Remove carriage-return and newline characters from the message before writing. |
| `delimiter` | Append this string to each message, commonly `'\n'` for newline-delimited records. |

RabbitMQ message bodies are decoded as UTF-8 text. The library passes text through unchanged by default; it does not parse JSON. Headers and delivery metadata are available internally but are not written to Firehose.

## Delivery and errors

Firehose write failures are emitted as `error` events. With manual acknowledgements enabled, RabbitMQ messages are acknowledged after successful Firehose writes. Failed messages remain unacknowledged; RabbitMQ can redeliver them if the channel or connection closes. Configure RabbitMQ prefetch and queue dead-letter/redelivery policies for your workload.

The library does not retry Firehose requests itself. AWS SDK retries apply to request-level failures; per-record failures in a successful batch are reported as errors for the affected message callbacks.

Call `stream.close()` during orderly shutdown. It returns a promise and closes the RabbitMQ channel/connection and the Firehose client.

## Development

```sh
npm test
npm audit
```

## Source

https://github.com/cyrus000/simple-rabbitmq-to-firehose
