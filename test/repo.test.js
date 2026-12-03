const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

function loadWithMocks(file, mocks) {
  const target = path.join(root, file);
  delete require.cache[target];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require(target);
  } finally {
    Module._load = originalLoad;
  }
}

function mockAWS() {
  class FirehoseClient {
    constructor(config) {
      this.config = config;
      this.requests = [];
    }

    send(command) {
      this.requests.push(command.input);
      return this.response;
    }

    destroy() { this.destroyed = true; }
  }

  class PutRecordBatchCommand {
    constructor(input) { this.input = input; }
  }
  return {
    FirehoseClient,
    sdk: { FirehoseClient, PutRecordBatchCommand }
  };
}

test('Firehose configures AWS and flushes on interval', async (t) => {
  const originalSetInterval = global.setInterval;
  let intervalCallback;
  global.setInterval = (callback, interval) => {
    intervalCallback = callback;
    assert.equal(interval, 10);
    return { unref() {} };
  };
  t.after(() => { global.setInterval = originalSetInterval; });

  const { sdk } = mockAWS();
  const Firehose = loadWithMocks('lib/firehose.js', { '@aws-sdk/client-firehose': sdk });
  const writer = new Firehose({
    region: 'test-region',
    deliveryStreamName: 'stream',
    interval: 10
  });
  assert.deepEqual(writer.firehose.config, {
    apiVersion: '2015-08-04',
    region: 'test-region'
  });

  let callbackResult;
  writer.firehose.response = Promise.resolve({ FailedPutCount: 0 });
  writer.write('hello', (err) => { callbackResult = err; });
  intervalCallback();
  assert.deepEqual(writer.firehose.requests[0], {
    DeliveryStreamName: 'stream',
    Records: [{ Data: 'hello' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbackResult, null);
});

test('Firehose rejects oversized records and reports a full batch', async () => {
  const { sdk } = mockAWS();
  const Firehose = loadWithMocks('lib/firehose.js', { '@aws-sdk/client-firehose': sdk });
  const writer = new Firehose({ deliveryStreamName: 'stream' });
  let tooLarge;
  writer.write('x'.repeat(1_000_001), (err) => { tooLarge = err; });
  assert.match(tooLarge.message, /max record size=1000001/);
  assert.equal(writer.batch.length, 0);

  writer.config.maxBatchSize = 2;
  let completed = 0;
  writer.firehose.response = Promise.resolve({ FailedPutCount: 0 });
  writer.write('one', () => { completed++; });
  writer.write('two', () => { completed++; });
  assert.equal(writer.firehose.requests.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, 2);
});

test('Firehose maps request errors and individual record failures to callbacks', async () => {
  const { sdk } = mockAWS();
  const Firehose = loadWithMocks('lib/firehose.js', { '@aws-sdk/client-firehose': sdk });
  const writer = new Firehose({ deliveryStreamName: 'stream', maxBatchSize: 2 });
  const results = [];
  writer.firehose.response = Promise.reject(new Error('request failed'));
  writer.write('a', (err) => results.push(err));
  writer.write('b', (err) => results.push(err));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(results[0].message, 'request failed');
  assert.equal(results[1].message, 'request failed');

  writer.firehose.response = Promise.resolve({
    FailedPutCount: 1,
    RequestResponses: [{ ErrorMessage: 'record failed' }, {}]
  });
  writer.write('c', (err) => results.push(err));
  writer.write('d', (err) => results.push(err));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(results[2], 'record failed');
  assert.equal(results[3], null);
});

test('Firehose preserves records across byte-limit flushes and skips empty flushes', async () => {
  const { sdk } = mockAWS();
  const Firehose = loadWithMocks('lib/firehose.js', { '@aws-sdk/client-firehose': sdk });
  const writer = new Firehose({ deliveryStreamName: 'stream' });
  writer.firehose.response = Promise.resolve({ FailedPutCount: 0 });
  let completed = 0;
  const record = 'x'.repeat(1_000_000);

  for (let i = 0; i < 4; i++) writer.write(record, () => { completed++; });
  writer.write(record, () => { completed++; });
  assert.equal(writer.firehose.requests.length, 1);
  assert.equal(writer.firehose.requests[0].Records.length, 4);
  assert.equal(writer.batch.length, 1);
  writer.writeBatch();
  assert.equal(writer.firehose.requests.length, 2);
  assert.equal(writer.firehose.requests[1].Records.length, 1);
  writer.writeBatch();
  assert.equal(writer.firehose.requests.length, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, 5);

  await writer.close();
  assert.equal(writer.firehose.destroyed, true);
});

test('Firehose close flushes buffered records before destroying the client', async () => {
  const { sdk } = mockAWS();
  const Firehose = loadWithMocks('lib/firehose.js', { '@aws-sdk/client-firehose': sdk });
  const writer = new Firehose({ deliveryStreamName: 'stream' });
  let completed = false;
  writer.write('pending', () => { completed = true; });
  writer.firehose.response = Promise.resolve({ FailedPutCount: 0 });
  await writer.close();
  assert.equal(writer.firehose.requests.length, 1);
  assert.equal(completed, true);
  assert.equal(writer.firehose.destroyed, true);
});

test('amqplib connects, configures the channel, consumes, and acknowledges', async () => {
  const connection = new EventEmitter();
  connection.close = async () => {};
  const calls = [];
  let consumeCallback;
  const channel = {
    async assertQueue(...args) { calls.push(['queue', ...args]); },
    async bindQueue(...args) { calls.push(['bind', ...args]); },
    async prefetch(...args) { calls.push(['prefetch', ...args]); },
    async consume(...args) {
      calls.push(['consume', args[0], args[2]]);
      consumeCallback = args[1];
      return { consumerTag: 'consumer-1' };
    },
    async cancel(tag) { calls.push(['cancel', tag]); },
    ack(...args) { calls.push(['ack', ...args]); },
    close: async () => { calls.push(['channel-close']); }
  };
  connection.createChannel = async () => channel;
  const amqplib = {
    async connect(...args) {
      calls.push(['connect', ...args]);
      return connection;
    }
  };
  const AMQP = loadWithMocks('lib/amqp.js', { amqplib });
  const client = new AMQP();
  const received = [];
  client.on('data', (...args) => received.push(args));
  client.on('error', (err) => { throw err; });
  const config = {
    host: 'rabbit.local',
    port: 5673,
    login: 'user name',
    password: 'secret',
    vhost: '/events',
    connectionTimeout: 5000,
    queue: 'events',
    queueOptions: { durable: true },
    subscriptionOptions: { ack: true, prefetchCount: 25 },
    bindings: [{ exchange: 'topic', routingKey: 'event.*' }]
  };

  await client.start(config);
  assert.deepEqual(calls[0], ['connect', {
    protocol: 'amqp',
    hostname: 'rabbit.local',
    port: 5673,
    username: 'user name',
    password: 'secret',
    vhost: '/events'
  }, { timeout: 5000 }]);
  assert.deepEqual(calls.slice(1, 4), [
    ['queue', 'events', { durable: true }],
    ['bind', 'events', 'topic', 'event.*'],
    ['prefetch', 25]
  ]);
  assert.deepEqual(calls[4], ['consume', 'events', { noAck: false }]);

  const message = {
    content: Buffer.from('payload'),
    properties: { headers: { source: 'test' } },
    fields: { routingKey: 'event.created' }
  };
  consumeCallback(message);
  assert.equal(received[0][0], 'payload');
  assert.deepEqual(received[0][1], { source: 'test' });
  assert.deepEqual(received[0][2], message.fields);
  received[0][3].acknowledge(false);
  assert.deepEqual(calls[5], ['ack', message, false]);
  await client.close();
  assert.deepEqual(calls.slice(-2), [['cancel', 'consumer-1'], ['channel-close']]);
});

test('amqplib supports URL config and emits setup/connection errors', async () => {
  const connection = new EventEmitter();
  connection.createChannel = async () => ({
    assertQueue: async () => {},
    consume: async (_queue, callback) => {
      callback(null);
      return { consumerTag: 'consumer-2' };
    },
    cancel: async () => {}
  });
  const AMQP = loadWithMocks('lib/amqp.js', {
    amqplib: { connect: async () => connection }
  });
  const client = new AMQP();
  const errors = [];
  client.on('error', (err) => errors.push(err));
  await client.start({ url: 'amqp://broker/vhost', queue: 'q' });
  connection.emit('error', new Error('connection failed'));
  assert.equal(errors[0].message, 'connection failed');

  let setupError;
  const rejected = loadWithMocks('lib/amqp.js', {
    amqplib: { connect: async () => { throw new Error('connect failed'); } }
  });
  const rejectedClient = new rejected();
  rejectedClient.on('error', (err) => { setupError = err; });
  await rejectedClient.start({});
  assert.equal(setupError.message, 'connect failed');
});

test('Stream transforms messages, acknowledges only successful writes, and emits errors', () => {
  const writes = [];
  let rmqInstance;
  class AMQP extends EventEmitter {
    constructor() { super(); rmqInstance = this; }
    start(config) { this.config = config; }
  }
  class Firehose {
    constructor(config) { this.config = config; }
    write(payload, callback) { writes.push({ payload, callback }); }
  }
  const Stream = loadWithMocks('lib/stream.js', { './amqp': AMQP, './firehose': Firehose });
  const stream = new Stream();
  const errors = [];
  stream.on('error', (err) => errors.push(err));
  const config = {
    rmq: { subscriptionOptions: { ack: true } },
    firehose: { deliveryStreamName: 'stream' },
    stream: { stripNewLine: true, delimiter: '\n' }
  };
  stream.createStream(config);

  let acknowledged = 0;
  const message = { acknowledge: (multiple) => {
    assert.equal(multiple, false);
    acknowledged++;
  }};
  rmqInstance.emit('data', { value: 'line\nbreak' }, {}, {}, message);
  assert.equal(writes[0].payload, '{"value":"line\\nbreak"}\n');
  assert.equal(acknowledged, 0);
  writes[0].callback(null);
  assert.equal(acknowledged, 1);

  rmqInstance.emit('data', 'other\r\npayload', {}, {}, message);
  writes[1].callback(new Error('write failed'));
  assert.equal(acknowledged, 1);
  assert.equal(errors[0].message, 'write failed');
  assert.equal(stream.stripNewLine('a\r\nb'), 'ab');
});

test('Stream passes strings through and closes its resources', async () => {
  const writes = [];
  let rmqInstance;
  class AMQP extends EventEmitter {
    constructor() { super(); rmqInstance = this; }
    start() {}
    async close() { this.closed = true; }
  }
  class Firehose {
    constructor() {}
    write(payload, callback) { writes.push({ payload, callback }); }
    close() { this.closed = true; }
  }
  const Stream = loadWithMocks('lib/stream.js', { './amqp': AMQP, './firehose': Firehose });
  const stream = new Stream();
  let receivedError;
  stream.on('error', (err) => { receivedError = err; });
  stream.createStream({ rmq: {}, firehose: {} });
  const connectionError = new Error('amqp error');
  rmqInstance.emit('error', connectionError);
  assert.equal(receivedError, connectionError);
  rmqInstance.emit('data', 'already a string', {}, {}, { acknowledge() {
    assert.fail('acknowledgements are disabled');
  }});
  assert.equal(writes[0].payload, 'already a string');
  writes[0].callback(null);
  await stream.close();
  assert.equal(rmqInstance.closed, true);
});
