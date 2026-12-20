// equal:    a dead worker is noticed after 10 s (the least pg-boss allows), checked every second,
//           and workers are woken by LISTEN/NOTIFY, as TaskRelay's are.
// defaults: whatever the library does when only the queue and the retries are set.
// Both allow 5 attempts, like TaskRelay.
export const equal = (process.env.PROFILE ?? 'equal') === 'equal';
export const bossOptions = equal ? { superviseIntervalSeconds: 1, monitorIntervalSeconds: 1, useListenNotify: true } : {};
export const queueOptions = { retryLimit: 4, ...(equal ? { heartbeatSeconds: 10, retryDelay: 0, notify: true } : {}) };
export const workOptions = { includeMetadata: true, ...(equal ? { pollingIntervalSeconds: 0.5, notifyPollingIntervalSeconds: 1, burstWhenBatchFull: true } : {}) };
