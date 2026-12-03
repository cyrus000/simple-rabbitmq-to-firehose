const AMQP = require('./amqp');
const Firehose = require('./firehose');
const Events = require('node:events');

class Stream extends Events {
  constructor() {
    super();
  }

  /**
   * 
   * @param {object} config
   */
  createStream(config) {
    const rmq = new AMQP();
    const firehoseWriter = new Firehose(config.firehose);
    this.rmq = rmq;
    this.firehoseWriter = firehoseWriter;
    
    rmq.on('error', (err) => {
      this.emit('error', err)
    });

    rmq.on('data', (msg, headers, deliveryInfo, messageObject) => {
      let payload = msg;

      if (typeof payload === 'object') {
        payload = JSON.stringify(payload);
      }

      if (config.stream && config.stream.stripNewLine) {
        payload = this.stripNewLine(payload)
      }

      if (config.stream && config.stream.delimiter) {
        payload += config.stream.delimiter
      }

      firehoseWriter.write(payload, (err) => {
        if (err) {
          this.emit('error', err);
          return;
        }

        if (config.rmq.subscriptionOptions && config.rmq.subscriptionOptions.ack) {
          messageObject.acknowledge(false);
        }
      });

    });

    this.startPromise = rmq.start(config.rmq);
    return this;
  }

  async close() {
    if (this.startPromise) await this.startPromise;
    if (this.rmq && this.rmq.stop) await this.rmq.stop();
    try {
      if (this.firehoseWriter && this.firehoseWriter.close) {
        await this.firehoseWriter.close();
      }
    } finally {
      if (this.rmq && this.rmq.close) await this.rmq.close();
    }
  }

  /**
   * 
   * @param {string} str
   * @returns {void|XML|string|*}
   */
  stripNewLine(str) {
    return str.replace(/(\r\n|\n|\r)/gm, "");
  }
}


module.exports = Stream;
