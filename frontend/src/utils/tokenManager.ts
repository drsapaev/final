/**
 * Централизованное управление токенами аутентификации
 *
 * ВАЖНО: Использовать ТОЛЬКО этот модуль для работы с токенами!
 * Единственный источник истины для ключей токенов.
 *
 * PR-39 / P0-2: Tokens migrated from localStorage to sessionStorage.
 * localStorage persists across browser sessions (until manually cleared) —
 * a stolen device or shared computer exposes tokens indefinitely.
 * sessionStorage is cleared when the tab closes, limiting the exposure window.
 */
import logger from './logger';
import { safeJsonParse } from '../utils/safeJsonParse';
import { decodeJwtClaims, numericClaim } from './jwt';
import { changeRefreshGeneration } from '../api/refreshCoordination';

const TOKEN_KEY = 'auth_token';
const REFRESH_TOKEN_KEY = 'refresh_token';
const USER_KEY = 'user';

// The Mini App has a different principal, audience and refresh endpoint.
// Keep its credentials in a dedicated tab-scoped namespace.
const MINI_APP_SESSION_KEY = 'telegram_mini_app_session';
export interface TelegramMiniAppStoredSession {
  context: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
}
let miniAppMemory: TelegramMiniAppStoredSession | null = null;
let miniAppStorageAvailable = true;

export const miniAppTokenManager = {
  get(): TelegramMiniAppStoredSession | null {
    if (!miniAppStorageAvailable) return miniAppMemory;
    let serialized: string | null;
    try {
      serialized = sessionStorage.getItem(MINI_APP_SESSION_KEY);
    } catch {
      miniAppStorageAvailable = false;
      return miniAppMemory;
    }
    try {
      const value: unknown = JSON.parse(serialized || 'null');
      if (!value || typeof value !== 'object') return null;
      const row = value as Record<string, unknown>;
      if (typeof row.context !== 'string' || typeof row.access_token !== 'string'
        || typeof row.refresh_token !== 'string' || typeof row.expires_at !== 'number') return null;
      return row as unknown as TelegramMiniAppStoredSession;
    } catch {
      return null;
    }
  },
  set(value: TelegramMiniAppStoredSession): void {
    miniAppMemory = value;
    try {
      sessionStorage.setItem(MINI_APP_SESSION_KEY, JSON.stringify(value));
    } catch {
      miniAppStorageAvailable = false;
    }
  },
  clear(): void {
    miniAppMemory = null;
    try {
      sessionStorage.removeItem(MINI_APP_SESSION_KEY);
    } catch {
      miniAppStorageAvailable = false;
    }
  },
};

/**
 * Менеджер токенов
 */
export const tokenManager = {
  /** Получить access token */
  getAccessToken(): string | null {
    try {
      // PR-39 / P0-2: sessionStorage instead of localStorage
      const t = sessionStorage.getItem(TOKEN_KEY);
      return t ? t.trim() : null;
    } catch (error) {
      logger.error('Error reading access token:', error);
      return null;
    }
  },

  /** Установить access token */
  setAccessToken(token: string | null | undefined): void {
    try {
      if (token) {
        const trimmed = typeof token === 'string' ? token.trim() : token;
        if (trimmed) {
          sessionStorage.setItem(TOKEN_KEY, String(trimmed));
        } else {
          sessionStorage.removeItem(TOKEN_KEY);
        }
      } else {
        sessionStorage.removeItem(TOKEN_KEY);
      }
    } catch (error) {
      logger.error('Error setting access token:', error);
    }
  },

  /** Получить refresh token */
  getRefreshToken(): string | null {
    try {
      return sessionStorage.getItem(REFRESH_TOKEN_KEY);
    } catch (error) {
      logger.error('Error reading refresh token:', error);
      return null;
    }
  },

  /** Установить refresh token */
  setRefreshToken(token: string | null | undefined): void {
    try {
      if (token) {
        if (sessionStorage.getItem(REFRESH_TOKEN_KEY) === token) return;
        sessionStorage.setItem(REFRESH_TOKEN_KEY, token);
      } else {
        sessionStorage.removeItem(REFRESH_TOKEN_KEY);
      }
      changeRefreshGeneration(Boolean(token));
    } catch (error) {
      logger.error('Error setting refresh token:', error);
    }
  },

  /** Получить данные пользователя */
  getUserData(): Record<string, unknown> | null {
    try {
      const data = sessionStorage.getItem(USER_KEY);
      if (!data) return null;
      // safeJsonParse result is unknown — narrow to object or null.
      const parsed: unknown = safeJsonParse(data);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch (error) {
      logger.error('Error reading user data:', error);
      return null;
    }
  },

  /** Установить данные пользователя */
  setUserData(userData: Record<string, unknown> | null | undefined): void {
    try {
      if (userData) {
        sessionStorage.setItem(USER_KEY, JSON.stringify(userData));
      } else {
        sessionStorage.removeItem(USER_KEY);
      }
    } catch (error) {
      logger.error('Error setting user data:', error);
    }
  },

  /** Очистить все токены и данные пользователя */
  clearAll(): void {
    try {
      sessionStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(REFRESH_TOKEN_KEY);
      changeRefreshGeneration(false);
      sessionStorage.removeItem(USER_KEY);
    } catch (error) {
      logger.error('Error clearing tokens:', error);
    }
  },

  /** Проверить наличие access token */
  hasToken(): boolean {
    return !!this.getAccessToken();
  },

  /**
   * Проверить валидность токена (базовая проверка).
   * JWT format check + exp claim check — AUTH-FE-001 (audit 3886):
   * ошибка декода payload теперь fail-closed (раньше — true из catch);
   * трёхчастные строки без числового exp остаются «валидными» на
   * UI-уровне (backend отклонит их на следующем /me).
   */
  isTokenValid(): boolean {
    const token = this.getAccessToken();
    if (!token) return false;

    // AUTH-FE-001 (audit 3886): fail-closed на UI-уровне. Прежний код
    // возвращал TRUE из catch: битый/нечитаемый JWT-_payload (в т.ч.
    // легальные Base64URL `-`/`_`, на которых падал «сырой» atob)
    // считался «валидным» — истёкший токен мог при этом прочитаться как
    // валидный. Теперь ошибка декода честно отклоняет токен; сервер
    // остаётся авторитетом на /me.
    const claims = decodeJwtClaims(token);
    if (claims === null) return false;

    const exp = numericClaim(claims, 'exp');
    if (exp === null) {
      // Трёхчастная строка без числового exp — не считаем истёкшим
      // на UI-уровне (backend отклонит на следующем /me).
      return true;
    }
    return Date.now() < exp * 1000;
  },
};

export const TOKEN_KEYS = {
  TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  USER_KEY,
} as const;

export default tokenManager;
