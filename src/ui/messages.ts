import type {
  MessageErrorResponse,
  PopupState,
  PopupToBackgroundMessage,
  TabBlockLogsState,
} from '../shared/types.js';
import { isErrorResponse } from '../shared/ui.js';

type LogsQueryMessage = Extract<PopupToBackgroundMessage, { type: 'GET_TAB_BLOCK_LOGS' }>;
type PopupActionMessage = Exclude<PopupToBackgroundMessage, LogsQueryMessage>;

export async function sendUiMessage(message: LogsQueryMessage): Promise<TabBlockLogsState>;
export async function sendUiMessage(message: PopupActionMessage): Promise<PopupState>;
export async function sendUiMessage(
  message: PopupToBackgroundMessage,
): Promise<PopupState | TabBlockLogsState> {
  const response = (await chrome.runtime.sendMessage(message)) as
    | PopupState
    | TabBlockLogsState
    | MessageErrorResponse
    | undefined;
  if (!response || isErrorResponse(response)) {
    throw new Error(response?.error ?? 'EMPTY_RESPONSE');
  }
  return response;
}
