import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Paperclip } from 'lucide-react';
import type { AxiosResponse } from 'axios';
import { api, getAuthSessionGeneration, type AuthSessionRequestConfig } from '../../api/client';
import { useTranslation } from '../../i18n/useTranslation';

interface AttachmentRoute {
  path: string;
  name: string | null;
}

const isControl = (char: string) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127;
const isPathSeparator = (char: string) => char === '/' || char === '\\';

// Only the two relative routes emitted by the chat API are eligible for an
// authenticated request. Never forward an arbitrary message URL to the client.
export function resolveChatAttachment(raw: unknown, messageId: unknown): AttachmentRoute | null {
  if (typeof raw !== 'string' || [...raw].some(char => isControl(char) || char === '\\' || char === '#')) return null;
  const [pathname, query = ''] = raw.split(/\?(.*)/s, 2);
  const match = /^\/api\/v1\/messages\/download\/(?:(\d+)\/)?([^/]+)$/.exec(pathname);
  if (!match) return null;
  const [, id, encodedFilename] = match;
  if (id && (id !== String(messageId) || !/^[1-9]\d*$/.test(id))) return null;
  try {
    const filename = decodeURIComponent(encodedFilename);
    if (!/^\d{8}_\d{6}_.+$/.test(filename) ||
        filename !== filename.trim() || [...filename].some(char => isControl(char) || isPathSeparator(char))) return null;
    const name = new URLSearchParams(query).get('name');
    // The URL's display name is untrusted text. It is not sent as a query
    // parameter, and cannot specify a filesystem path.
    const safeName = name ? [...name].map(char => isControl(char) || isPathSeparator(char) ? '_' : char).join('').trim() || null : null;
    return {
      path: '/messages/download/' + (id ? id + '/' : '') + encodeURIComponent(filename),
      name: safeName,
    };
  } catch {
    return null;
  }
}

// Keep the native fetch cache mode and add the directive understood by old
// workers. A separate API origin is not intercepted by our worker; avoid a
// new cross-origin preflight header and keep its existing CORS contract.
export function chatAttachmentRequestConfig(signal: AbortSignal, generation: number, path: string): AuthSessionRequestConfig {
  let sameOrigin = false;
  try {
    // Compare the actual Axios target, not the untrusted message URL.
    sameOrigin = new URL(api.getUri({ url: path })).origin === window.location.origin;
  } catch {
    // No extra header for an unresolved origin. Session binding and the
    // independent response check still fail closed on untrusted responses.
  }
  return {
    responseType: 'blob',
    signal,
    expectedAuthSessionGeneration: generation,
    adapter: 'fetch',
    fetchOptions: { cache: 'no-store' },
    ...(sameOrigin ? { headers: { 'Cache-Control': 'no-store' } } : {}),
  };
}

function verifiedAttachmentBlob(response: AxiosResponse<Blob>): Blob {
  // Axios response headers expose the parsed fields as own entries. Do not
  // re-normalize a malformed raw value before validating its directive.
  const policies = Object.entries(response.headers ?? {}).filter(([name]) => name.toLowerCase() === 'cache-control');
  const policy = policies.length === 1 ? policies[0][1] : undefined;
  // The authorized file endpoint emits private, no-store. Legacy workers
  // can return a stale 200 without this marker before contacting it.
  // Accept an actual standalone no-store directive, not a substring or a
  // value inside another quoted directive. Missing/ambiguous policy fails closed.
  if (typeof policy !== 'string' || /["\r\n]/.test(policy) ||
      !policy.split(',').some(directive => directive.trim().toLowerCase() === 'no-store') ||
      !(response.data instanceof Blob)) {
    throw new Error('Unverified attachment response');
  }
  return response.data;
}

const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

interface ChatAttachmentProps {
  messageId: unknown;
  content: unknown;
  image: boolean;
  sessionGeneration: number;
  participant: boolean;
}

const ChatAttachment = ({ messageId, content, image, sessionGeneration, participant }: ChatAttachmentProps) => {
  const { t } = useTranslation();
  // An attachment observer belongs to the login that admitted its message.
  // A replacement generation must not relabel an existing row.
  const ownerGeneration = useRef(sessionGeneration).current;
  const retiredRef = useRef(false);
  const [retired, setRetired] = useState(false);
  const route = participant && !retired && ownerGeneration === sessionGeneration &&
    getAuthSessionGeneration() === ownerGeneration ? resolveChatAttachment(content, messageId) : null;
  const path = route?.path;
  const name = route?.name || t('misc.cw_file_default');
  const [preview, setPreview] = useState<{ path: string; generation: number; url: string; blob: Blob } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const downloadRef = useRef<AbortController | null>(null);
  const disposePreviewRef = useRef<(() => void) | null>(null);
  const stillOwned = useCallback(() => !retiredRef.current && getAuthSessionGeneration() === ownerGeneration, [ownerGeneration]);

  useLayoutEffect(() => {
    const retire = () => {
      retiredRef.current = true;
      disposePreviewRef.current?.();
      downloadRef.current?.abort();
      downloadRef.current = null;
      setPreview(null);
      setIsLoading(false);
      setRetired(true);
    };
    const checkOwner = () => {
      if (getAuthSessionGeneration() !== ownerGeneration) retire();
    };
    window.addEventListener('authStateChanged', checkOwner);
    window.addEventListener('authSessionEnded', retire);
    checkOwner();
    return () => {
      window.removeEventListener('authStateChanged', checkOwner);
      window.removeEventListener('authSessionEnded', retire);
    };
  }, [ownerGeneration]);

  const currentPreview = preview && preview.path === path && preview.generation === sessionGeneration ? preview : null;

  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    const dispose = () => {
      controller.abort();
      if (url) {
        URL.revokeObjectURL(url);
        url = null;
      }
    };
    disposePreviewRef.current = dispose;
    setPreview(null);
    setFailed(false);
    setIsLoading(false);
    if (image && path && stillOwned()) {
      const config = chatAttachmentRequestConfig(controller.signal, sessionGeneration, path);
      void api.get<Blob>(path, config).then(response => {
        if (controller.signal.aborted || !stillOwned()) return;
        const data = verifiedAttachmentBlob(response);
        if (!RASTER_TYPES.has(data.type.toLowerCase())) return;
        url = URL.createObjectURL(data);
        setPreview({ path, generation: sessionGeneration, url, blob: data });
      }).catch(() => {
        if (!controller.signal.aborted && stillOwned()) setFailed(true);
      });
    }
    return () => {
      dispose();
      if (disposePreviewRef.current === dispose) disposePreviewRef.current = null;
      downloadRef.current?.abort();
      downloadRef.current = null;
    };
  }, [path, image, sessionGeneration, stillOwned]);

  const download = async () => {
    if (!path || downloadRef.current || !stillOwned()) return;
    const controller = new AbortController();
    downloadRef.current = controller;
    setIsLoading(true);
    setFailed(false);
    try {
      const config = chatAttachmentRequestConfig(controller.signal, sessionGeneration, path);
      const data = currentPreview?.blob ?? verifiedAttachmentBlob(await api.get<Blob>(path, config));
      if (controller.signal.aborted || !stillOwned()) return;
      // Download, never navigate to an untrusted active document in our origin.
      const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      try {
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(url);
      }
    } catch {
      if (!controller.signal.aborted && stillOwned()) setFailed(true);
    } finally {
      if (downloadRef.current === controller) {
        downloadRef.current = null;
        if (!controller.signal.aborted && stillOwned()) setIsLoading(false);
      }
    }
  };

  if (!path) return <div className="message-file"><Paperclip size={16} /><span>{t('misc.cw_file_default')}</span></div>;

  return <div className={image ? 'message-image' : 'message-file'}>
    {currentPreview && <img src={currentPreview.url} alt={name} />}
    <button type="button" className="file-link" disabled={isLoading} onClick={() => void download()}>
      <Paperclip size={16} aria-hidden="true" />
      <span>{name}</span>
    </button>
    {failed && <span role="alert">{t('misc.ue_download_error_toast')}</span>}
  </div>;
};

export default ChatAttachment;
