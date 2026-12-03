const { FirehoseClient, PutRecordBatchCommand } = require('@aws-sdk/client-firehose');
const MAX_RECORD_SIZE = 1000000;
const MAX_BATCH_SIZE = 4000000;
const MAX_RECORDS_PER_BATCH = 500;
const DEFAULT_FIREHOSE_API = '2015-08-04';
class FirehoseWriter {
  constructor(config) {
    this.firehose = new FirehoseClient({
      apiVersion: config.apiVersion || DEFAULT_FIREHOSE_API,
      region: config.region
    });
    this.config = config;
    this.batch = [];
    this.callbacks = [];
    this.size = 0;
    this.pending = new Set();

    if (config.interval) {
      this.interval = setInterval(() => this.writeBatch(), config.interval);
      if (this.interval.unref) this.interval.unref();
    }
  }

  /**
   * 
   * @param {string} data
   * @param {function} cb
   */
  write(data, cb) {
    const dataSize = Buffer.byteLength(data, 'utf8');

    if (dataSize > MAX_RECORD_SIZE) {
      cb(new Error(`max record size=${dataSize}`));
      return;
    }


    if (this.size + dataSize > MAX_BATCH_SIZE) {
      this.writeBatch();
    }

    this.batch.push({Data: data});
    this.callbacks.push(cb);
    this.size += dataSize;
    if (this.batch.length >= MAX_RECORDS_PER_BATCH || (
      this.config.maxBatchSize && this.batch.length >= this.config.maxBatchSize
    )) {
      this.writeBatch();
    }
  }

  /**
   * 
   */
  writeBatch() {
    if (this.batch.length === 0) return Promise.resolve();

    const batch = this.batch;
    const callbacks = this.callbacks;

    this.size = 0;
    this.batch = [];
    this.callbacks = [];
    return this.writeFirehose(batch, callbacks);
  }

  async close() {
    if (this.closed) return;
    if (this.interval) clearInterval(this.interval);
    try {
      await this.writeBatch();
      await Promise.allSettled([...this.pending]);
    } finally {
      this.closed = true;
      this.firehose.destroy();
    }
  }

  /**
   * 
   * @param {object} data
   * @param {object} callbacks
   */
  writeFirehose(data, callbacks) {
    const params = {
      DeliveryStreamName: this.config.deliveryStreamName,
      Records: data
    };

    const operation = this.firehose.send(new PutRecordBatchCommand(params)).then((data) => {
      if (data.FailedPutCount === 0) {
        callbacks.forEach((cb) => {
          cb(null);
        });

        return;
      }

      const rows = data.RequestResponses || [];
      for (let i = 0; i < callbacks.length; i++) {
        const row = rows[i];
        callbacks[i](
          row && Object.prototype.hasOwnProperty.call(row, 'ErrorMessage')
            ? row.ErrorMessage
            : null
        );
      }
    }, (err) => {
      callbacks.forEach((cb) => cb(err));
    });
    this.pending.add(operation);
    operation.then(
      () => this.pending.delete(operation),
      () => this.pending.delete(operation)
    );
    return operation;
  }

}


module.exports = FirehoseWriter;
