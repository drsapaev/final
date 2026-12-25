import { formatNetworkErrorMessage, isNetworkFetchError } from '../../utils/networkErrorMessages';

const NETWORK_LOGIN_ERROR_MESSAGE =
  'Не удалось подключиться к серверу входа. Проверьте соединение и попробуйте снова через несколько секунд.';

const DEFAULT_LOGIN_ERROR_MESSAGE =
  'Не удалось войти в систему. Проверьте логин, пароль и доступность backend.';

interface FormatLoginErrorMessageArgs {
  responseStatus?: number | null;
  responseDetail?: string | null;
  responseMessage?: string | null;
  rawMessage?: string | null;
  fallbackMessage?: string;
}

export function formatLoginErrorMessage({
  responseStatus,
  responseDetail,
  responseMessage,
  rawMessage,
  fallbackMessage = DEFAULT_LOGIN_ERROR_MESSAGE,
}: FormatLoginErrorMessageArgs = {}): string {
  if (responseStatus === 401) {
    return 'Неверный логин или пароль';
  }

  if (responseStatus === 403) {
    return 'У вас нет доступа к системе';
  }

  if (responseStatus && responseStatus >= 500) {
    return 'Сервер входа временно недоступен. Попробуйте ещё раз позже.';
  }

  const loginFallbackMessage = isNetworkFetchError(rawMessage) ?
  NETWORK_LOGIN_ERROR_MESSAGE :
  fallbackMessage;

  return formatNetworkErrorMessage({
    responseDetail,
    responseMessage,
    rawMessage,
    fallbackMessage: loginFallbackMessage || NETWORK_LOGIN_ERROR_MESSAGE,
  });
}

export const LOGIN_ERROR_MESSAGES = {
  DEFAULT: DEFAULT_LOGIN_ERROR_MESSAGE,
  NETWORK: NETWORK_LOGIN_ERROR_MESSAGE,
};
