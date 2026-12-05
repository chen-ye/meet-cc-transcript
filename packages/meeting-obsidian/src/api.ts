import { requestUrl } from 'obsidian';

import {
  createMeetSinkClient,
  type MeetSinkClient,
} from './api-core';
import type {
  RequestUrlDescriptor,
  RequestUrlLikeResponse,
  SinkClientConfig,
} from './types';

export type { MeetSinkClient };

/**
 * Obsidian-native meet-sink HTTP client backed exclusively by Obsidian's
 * `requestUrl()` to bypass Electron CORS preflight restrictions.
 */
export function createObsidianSinkClient(
  getConfig: () => SinkClientConfig,
): MeetSinkClient {
  return createMeetSinkClient(
    (descriptor: RequestUrlDescriptor): Promise<RequestUrlLikeResponse> =>
      requestUrl({
        url: descriptor.url,
        method: descriptor.method,
        contentType: descriptor.contentType,
        body: descriptor.body,
        headers: descriptor.headers,
        throw: descriptor.throw ?? false,
      }),
    getConfig,
  );
}
