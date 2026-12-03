const amqplib = require('amqplib');
const Events = require('node:events');

class AMQP extends Events {
  async start(config) {
    try {
      const connectionOptions = config.url || {
        protocol: config.protocol || 'amqp',
        hostname: config.host || 'localhost',
        port: config.port || 5672,
        username: config.login || 'guest',
        password: config.password || 'guest',
        vhost: config.vhost || '/'
      };
      const socketOptions = config.connectionTimeout
        ? { timeout: config.connectionTimeout }
        : undefined;

      this.connection = await amqplib.connect(connectionOptions, socketOptions);
      this.connection.on('error', (err) => this.emit('error', err));
      this.connection.on('close', () => {
        if (!this.closing) this.emit('error', new Error('RabbitMQ connection closed'));
      });
      this.channel = await this.connection.createChannel();
      await this.channel.assertQueue(config.queue, config.queueOptions || {});

      for (const binding of (config.bindings || [])) {
        await this.channel.bindQueue(
          config.queue,
          binding.exchange,
          binding.routingKey
        );
      }

      const subscriptionOptions = config.subscriptionOptions || {};
      if (subscriptionOptions.prefetchCount) {
        await this.channel.prefetch(subscriptionOptions.prefetchCount);
      }

      const consumer = await this.channel.consume(config.queue, (message) => {
        if (!message) return;
        const messageObject = {
          acknowledge: (multiple) => this.channel.ack(message, multiple)
        };
        this.emit(
          'data',
          message.content.toString(),
          message.properties.headers || {},
          message.fields,
          messageObject
        );
      }, { noAck: !subscriptionOptions.ack });
      this.consumerTag = consumer.consumerTag;
    } catch (err) {
      await this.close();
      this.emit('error', err);
    }
  }

  async close() {
    this.closing = true;
    await this.stop().catch(() => {});
    const closing = [];
    if (this.channel && this.channel.close) {
      closing.push(Promise.resolve().then(() => this.channel.close()));
    }
    if (this.connection && this.connection.close) {
      closing.push(Promise.resolve().then(() => this.connection.close()));
    }
    await Promise.allSettled(closing);
  }

  async stop() {
    if (this.channel && this.consumerTag) {
      const consumerTag = this.consumerTag;
      this.consumerTag = null;
      await this.channel.cancel(consumerTag);
    }
  }
}

module.exports = AMQP;
