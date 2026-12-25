import { useTranslation } from '../../i18n/useTranslation';
import { api } from '../../api/client';
import { isCancel } from 'axios';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  Archive,
  BarChart3,
  Download,
  Eye,
  File,
  FileText,
  Grid,
  Image,
  List as ListIcon,
  Music,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  Upload as UploadIcon,
  Video,
  X
} from 'lucide-react';

import { useTheme } from '../../contexts/ThemeContext';
import logger from '../../utils/logger';
// P-013 fix: shared ConfirmDialog hook replacing native confirm() calls.
import { useConfirm } from '../common/ConfirmDialog';
import {
  AppEmpty,
  AppLoading,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Input,
  Progress,
  SegmentedControl,
  Select,
  Tooltip,
} from '../ui/macos';
import { DataTable } from '../ui/DataTable';

const pageStyles: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--mac-spacing-4)',
  width: '100%',
  minWidth: 0,
  padding: 'clamp(12px, 2vw, 20px)'
};

const headerStyles: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  gap: 'var(--mac-spacing-3)',
  flexWrap: 'wrap'
};

const toolbarStyles: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 'var(--mac-spacing-3)',
  flexWrap: 'wrap'
};

const filterGridStyles = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 180px), 1fr))',
  gap: '10px',
  alignItems: 'end'
};

const fileGridStyles = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
  gap: 'var(--mac-spacing-3)'
};

const iconButtonStyle: CSSProperties = {
  width: '32px',
  height: '32px',
  padding: 0
};

type Translator = (key: string, options?: Record<string, unknown>) => string;

type FileTypeKey = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'xray' | 'other';

interface FileItem {
  id: string | number;
  filename?: string;
  original_filename?: string;
  title?: string;
  file_type?: string;
  file_size?: number;
  created_at?: string;
  permission?: string;
  [key: string]: unknown;
}

interface FileFilters {
  fileType: string;
  permission: string;
  dateFrom: string;
  dateTo: string;
  sizeMin: string;
  sizeMax: string;
}

const fileTypeOptions = (t: Translator) => [
  { value: '', label: t('misc.fm_filter_type_all') },
  { value: 'image', label: t('misc.fm_filter_type_images') },
  { value: 'video', label: t('misc.fm_filter_type_video') },
  { value: 'audio', label: t('misc.fm_filter_type_audio') },
  { value: 'document', label: t('misc.fm_filter_type_documents') },
  { value: 'archive', label: t('misc.fm_filter_type_archives') },
  { value: 'xray', label: t('misc.fm_filter_type_xray') }
];

const permissionOptions = (t: Translator) => [
  { value: '', label: t('misc.fm_filter_perm_all') },
  { value: 'public', label: t('misc.fm_filter_perm_public') },
  { value: 'private', label: t('misc.fm_filter_perm_private') },
  { value: 'restricted', label: t('misc.fm_filter_perm_restricted') },
  { value: 'confidential', label: t('misc.fm_filter_perm_confidential') }
];

// === Domain types ===
// Shape returned by GET /files/statistics — backend response is dynamic,
// so we expose the canonical fields the UI reads and let extra fields ride
// along via the index signature.
interface FileStorageUsage {
  used_bytes?: number;
  max_bytes?: number;
  [key: string]: unknown;
}

interface FileManagerStats {
  total_files?: number;
  total_size?: number;
  files_by_type?: Record<string, number>;
  storage_usage?: FileStorageUsage | null;
  [key: string]: unknown;
}

const fileTypeLabels = (t: Translator): Record<FileTypeKey, string> => ({
  image: t('misc.fm_label_image'),
  video: t('misc.fm_label_video'),
  audio: t('misc.fm_label_audio'),
  document: t('misc.fm_label_document'),
  archive: t('misc.fm_label_archive'),
  xray: t('misc.fm_label_xray'),
  other: t('misc.fm_label_other')
});

const fileTypeColors: Record<FileTypeKey, string> = {
  image: 'var(--mac-success)',
  video: 'var(--mac-accent-purple)',
  audio: 'var(--mac-accent-blue)',
  document: 'var(--mac-warning)',
  archive: 'var(--mac-text-tertiary)',
  xray: 'var(--mac-error)',
  other: 'var(--mac-text-tertiary)'
};

// The backend uses integer IDs. Keep external path fragments out of the
// authenticated request client, even if a malformed list response is received.
const fileActionPath = (id: string | number, suffix = ''): string => {
  const value = String(id);
  if (!/^[1-9]\d*$/.test(value)) throw new Error('Invalid file identifier');
  return `/files/${value}${suffix}`;
};

// A preview creates a same-origin blob document. Never navigate to active
// HTML/SVG/XML (including legacy uploads with a spoofed Content-Type).
const safePreviewTypes = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp',
  'image/avif', 'image/tiff', 'application/pdf', 'text/plain', 'text/csv',
]);

const FileManager = () => {
  useTheme();
  const { t: rawT } = useTranslation();
  const t = rawT;
  // P-013 fix: shared ConfirmDialog hook (replaces 1 native confirm() call).
  const [confirmRaw, confirmDialog] = useConfirm();
  const confirm = confirmRaw;
  const [loading, setLoading] = useState(false);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [, setFolders] = useState<unknown[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<Array<string | number>>([]);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [searchQuery, setSearchQuery] = useState('');
  const [filters, setFilters] = useState<FileFilters>({
    fileType: '',
    permission: '',
    dateFrom: '',
    dateTo: '',
    sizeMin: '',
    sizeMax: ''
  });
  const [currentFolder] = useState<string | null>(null);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [showStatsModal, setShowStatsModal] = useState(false);
  const [stats, setStats] = useState<FileManagerStats | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploading, setUploading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewUrlsRef = useRef(new Set<string>());
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    const previewUrls = previewUrlsRef.current;
    return () => {
      mountedRef.current = false;
      previewUrls.forEach((url) => URL.revokeObjectURL(url));
      previewUrls.clear();
    };
  }, []);

  const loadFolders = useCallback(async () => {
    try {
      setFolders([]);
    } catch (error) {
      logger.error('Ошибка загрузки папок:', error);
    }
  }, []);

  const loadStats = useCallback(async () => {
    try {
      const { data } = await api.get<FileManagerStats>('/files/statistics');
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Invalid file statistics response');
      }
      if (mountedRef.current) setStats(data);
    } catch {
      // The client error may contain file metadata or authorization headers.
      logger.error('Ошибка загрузки статистики');
    }
  }, []);

  const loadFiles = useCallback(async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (currentFolder) params.append('folder_id', currentFolder);
      if (filters.fileType) params.append('file_type', filters.fileType);
      if (filters.permission) params.append('permission', filters.permission);
      if (filters.dateFrom) params.append('date_from', filters.dateFrom);
      if (filters.dateTo) params.append('date_to', filters.dateTo);
      if (filters.sizeMin) params.append('size_min', filters.sizeMin);
      if (filters.sizeMax) params.append('size_max', filters.sizeMax);
      if (searchQuery) params.append('search', searchQuery);

      const { data } = await api.get<{ files: FileItem[] }>('/files/', { params });
      if (!Array.isArray(data?.files)) throw new Error('Invalid file list response');
      if (mountedRef.current) setFiles(data.files);
    } catch {
      logger.error('Ошибка загрузки файлов');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [currentFolder, filters, searchQuery]);

  useEffect(() => {
    loadFiles();
    loadFolders();
    loadStats();
  }, [loadFiles, loadFolders, loadStats]);

  const getFileType = (file: File): FileTypeKey => {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const mimeType = file.type || '';

    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('video/')) return 'video';
    if (mimeType.startsWith('audio/')) return 'audio';
    if (['pdf', 'doc', 'docx', 'txt'].includes(ext)) return 'document';
    if (['zip', 'rar', '7z'].includes(ext)) return 'archive';
    if (['dcm', 'dicom'].includes(ext)) return 'xray';

    return 'other';
  };

  const getFileIcon = (file: FileItem, size = 24) => {
    const color = fileTypeColors[(file.file_type as FileTypeKey) || 'other'] || fileTypeColors.other;
    const iconProps = { size, style: { color } };

    switch (file.file_type) {
      case 'image':
      case 'xray':
        return <Image {...iconProps} />;
      case 'video':
        return <Video {...iconProps} />;
      case 'audio':
        return <Music {...iconProps} />;
      case 'document':
        return <FileText {...iconProps} />;
      case 'archive':
        return <Archive {...iconProps} />;
      default:
        return <File {...iconProps} />;
    }
  };

  const getFileDisplayName = (file: FileItem) => file.title || file.filename || file.original_filename || t('misc.fm_label_other');

  const formatFileSize = (bytes: unknown) => {
    const size = Number(bytes) || 0;
    if (size === 0) return '0 Bytes';

    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const index = Math.min(Math.floor(Math.log(size) / Math.log(k)), sizes.length - 1);
    return `${parseFloat((size / Math.pow(k, index)).toFixed(2))} ${sizes[index]}`;
  };

  const formatDate = (dateString: unknown) => {
    if (!dateString) return t('misc.fm_date_not_specified');
    const date = new Date(String(dateString));
    if (Number.isNaN(date.getTime())) return t('misc.fm_date_not_specified');

    return date.toLocaleDateString('ru-RU', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  };

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const uploadFiles = Array.from(event.target.files || []) as File[];
    if (uploadFiles.length === 0) return;

    setUploading(true);
    setUploadProgress(0);

    let cancelled = false;
    for (let index = 0; index < uploadFiles.length; index += 1) {
      if (!mountedRef.current) break;
      const file = uploadFiles[index];
      const formData = new FormData();
      formData.append('file', file);
      formData.append('file_type', getFileType(file));
      formData.append('permission', 'private');

      if (currentFolder) {
        formData.append('folder_id', currentFolder);
      }

      try {
        await api.post('/files/upload', formData, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
        if (!mountedRef.current) break;
        setUploadProgress(((index + 1) / uploadFiles.length) * 100);
      } catch (error) {
        // The shared client cancels requests belonging to a replaced session.
        // Do not send the remaining selected files under the next account.
        if (isCancel(error)) {
          cancelled = true;
          break;
        }
        logger.error('Ошибка загрузки файла');
      }
    }

    event.target.value = '';
    if (!mountedRef.current) return;
    setUploading(false);
    setUploadProgress(0);
    if (cancelled) return;
    await loadFiles();
    await loadStats();
  };

  const handleDownload = async (fileId: string | number, filename?: string) => {
    try {
      const { data } = await api.get<Blob>(fileActionPath(fileId, '/download'), { responseType: 'blob' });
      if (!mountedRef.current) return;
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      try {
        link.href = url;
        link.download = filename || 'file';
        document.body.appendChild(link);
        link.click();
      } finally {
        link.remove();
        URL.revokeObjectURL(url);
      }
    } catch {
      logger.error('Ошибка скачивания файла');
    }
  };

  const handlePreview = async (fileId: string | number) => {
    try {
      const { data } = await api.get<Blob>(fileActionPath(fileId, '/preview'), { responseType: 'blob' });
      if (!mountedRef.current) return;
      const type = data.type.split(';', 1)[0].trim().toLowerCase();
      if (!safePreviewTypes.has(type)) {
        logger.warn('Неподдерживаемый тип предварительного просмотра');
        return;
      }
      const url = URL.createObjectURL(data);
      previewUrlsRef.current.add(url);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      logger.error('Ошибка предварительного просмотра');
    }
  };

  const handleDelete = async (fileId: string | number) => {
    // P-013 fix: replaced native confirm() with shared useConfirm hook.
    const ok = await confirm({
      title: t('misc.fm_delete_title'),
      message: t('misc.fm_delete_message'),
      description: t('misc.fm_delete_description'),
      confirmLabel: t('misc.delete'),
      cancelLabel: t('misc.cancel'),
      intent: 'danger',
    });
    if (!ok || !mountedRef.current) return;

    try {
      await api.delete(fileActionPath(fileId));
      if (!mountedRef.current) return;
      setSelectedFiles((prev) => prev.filter((id) => id !== fileId));
      await loadFiles();
      await loadStats();
    } catch {
      logger.error('Ошибка удаления файла');
    }
  };

  const handleFilterChange = (key: keyof FileFilters, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  const clearFilters = () => {
    setFilters({
      fileType: '',
      permission: '',
      dateFrom: '',
      dateTo: '',
      sizeMin: '',
      sizeMax: ''
    });
    setSearchQuery('');
  };

  const toggleFileSelection = (fileId: string | number) => {
    setSelectedFiles((prev) =>
      prev.includes(fileId) ? prev.filter((id) => id !== fileId) : [...prev, fileId]
    );
  };

  const handleActivationKeyDown = (event: React.KeyboardEvent<HTMLElement>, action: () => void) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      action();
    }
  };

  const selectedCount = selectedFiles.length;

  const renderFileActions = (file: FileItem) => (
    <div style={{ display: 'flex', gap: 'var(--mac-spacing-2)', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
      <Tooltip decorativeHint content={t('misc.fm_title_preview')}>
        <Button
          variant="ghost"
          size="small"
          onClick={(event: React.MouseEvent<HTMLElement>) => {
            event.stopPropagation();
            handlePreview(file.id);
          }}
          aria-label={t('misc.fm_aria_preview_file', { name: getFileDisplayName(file) })}
          style={iconButtonStyle}
        >
          <Eye size={16} aria-hidden="true" focusable="false" />
        </Button>
      </Tooltip>
      <Tooltip decorativeHint content={t('misc.fm_title_download')}>
        <Button
          variant="ghost"
          size="small"
          onClick={(event: React.MouseEvent<HTMLElement>) => {
            event.stopPropagation();
            handleDownload(file.id, file.filename);
          }}
          aria-label={t('misc.fm_aria_download_file', { name: getFileDisplayName(file) })}
          style={iconButtonStyle}
        >
          <Download size={16} aria-hidden="true" focusable="false" />
        </Button>
      </Tooltip>
      <Tooltip decorativeHint content={t('misc.delete')}>
        <Button
          variant="ghost"
          size="small"
          onClick={(event: React.MouseEvent<HTMLElement>) => {
            event.stopPropagation();
            handleDelete(file.id);
          }}
          aria-label={t('misc.fm_aria_delete_file', { name: getFileDisplayName(file) })}
          style={{ ...iconButtonStyle, color: 'var(--mac-danger)' }}
        >
          <Trash2 size={16} aria-hidden="true" focusable="false" />
        </Button>
      </Tooltip>
    </div>
  );

  const renderFileGrid = () => (
    <div style={fileGridStyles}>
      {files.map((file) => {
        const isSelected = selectedFiles.includes(file.id);
        return (
          <Card
            key={file.id}
            padding="small"
            role="button"
            tabIndex={0}
            onClick={() => toggleFileSelection(file.id)}
            onKeyDown={(event) => handleActivationKeyDown(event, () => toggleFileSelection(file.id))}
            style={{
              minHeight: '184px',
              borderColor: isSelected ? 'var(--mac-accent-blue)' : 'var(--mac-card-border, var(--mac-border))',
              boxShadow: isSelected ? '0 0 0 3px rgba(0, 122, 255, 0.18)' : 'var(--mac-shadow-sm)'
            }}
          >
            <CardContent
              style={{
                display: 'flex',
                height: '100%',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 'var(--mac-spacing-3)'
              }}
            >
              <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                <div
                  style={{
                    display: 'flex',
                    width: '38px',
                    height: '38px',
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: 'var(--mac-radius-md)',
                    background: 'var(--mac-bg-secondary)'
                  }}
                >
                  {getFileIcon(file, 24)}
                </div>
                <div style={{ minWidth: 0 }}>
                  <h3
                    style={{
                      margin: 0,
                      fontSize: 'var(--mac-font-size-base)',
                      color: 'var(--mac-text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                    title={getFileDisplayName(file)}
                  >
                    {getFileDisplayName(file)}
                  </h3>
                  <p style={{ margin: '4px 0 0', fontSize: 'var(--mac-font-size-xs)', color: 'var(--mac-text-secondary)' }}>
                    {formatFileSize(file.file_size)}
                  </p>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--mac-spacing-2)' }}>
                <Badge size="small" variant="outline">
                  {fileTypeLabels(t)[(file.file_type as FileTypeKey) || 'other'] || file.file_type || t('misc.fm_label_other')}
                </Badge>
                <span style={{ fontSize: 'var(--mac-font-size-xs)', color: 'var(--mac-text-tertiary)' }}>
                  {formatDate(file.created_at)}
                </span>
              </div>

              {renderFileActions(file)}
            </CardContent>
          </Card>
        );
      })}
    </div>
  );

  const tableColumns = [
    {
      key: 'selected',
      title: (
        <Checkbox
          checked={files.length > 0 && selectedFiles.length === files.length}
          onChange={(checked: boolean) => setSelectedFiles(checked ? files.map((file) => file.id) : [])}
          aria-label={files.length > 0 && selectedFiles.length === files.length ? t('misc.fm_aria_deselect_all') : t('misc.fm_aria_select_all')}
        />
      ),
      render: (_value: unknown, row: Record<string, unknown>) => {
        const file = row as FileItem;
        return (
          <Checkbox
            checked={selectedFiles.includes(file.id)}
            onChange={(checked: boolean) =>
              setSelectedFiles((prev) => (checked ? [...prev, file.id] : prev.filter((id) => id !== file.id)))
            }
            aria-label={selectedFiles.includes(file.id) ? t('misc.fm_aria_deselect_file', { name: getFileDisplayName(file) }) : t('misc.fm_aria_select_file', { name: getFileDisplayName(file) })}
          />
        );
      }
    },
    {
      key: 'filename',
      title: t('misc.fm_col_filename'),
      render: (_value: unknown, row: Record<string, unknown>) => {
        const file = row as FileItem;
        return (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: '220px' }}>
            {getFileIcon(file, 22)}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 'var(--mac-font-weight-semibold)', color: 'var(--mac-text-primary)' }}>{getFileDisplayName(file)}</div>
              {file.original_filename && (
                <div style={{ fontSize: 'var(--mac-font-size-xs)', color: 'var(--mac-text-secondary)' }}>{file.original_filename}</div>
              )}
            </div>
          </div>
        );
      }
    },
    {
      key: 'file_type',
      title: t('misc.fm_col_type'),
      render: (value: unknown) => <Badge size="small" variant="outline">{fileTypeLabels(t)[(value as FileTypeKey) || 'other'] || String(value ?? '') || t('misc.fm_label_other')}</Badge>
    },
    {
      key: 'file_size',
      title: t('misc.fm_col_size'),
      render: (value: unknown) => formatFileSize(value)
    },
    {
      key: 'created_at',
      title: t('misc.fm_col_created'),
      render: (value: unknown) => formatDate(value)
    },
    {
      key: 'actions',
      title: t('misc.fm_col_actions'),
      render: (_value: unknown, row: Record<string, unknown>) => renderFileActions(row as FileItem)
    }
  ];

  const renderFileList = () => (
    <DataTable
      columns={tableColumns}
      data={files}
      sortable={false}
      emptyState={t('misc.fm_empty_state')}
    />
  );

  return (
    <div style={pageStyles}>
      <div style={headerStyles}>
        <div>
          <h1 style={{ margin: 0, fontSize: 'var(--mac-font-size-3xl)', lineHeight: 1.15, color: 'var(--mac-text-primary)' }}>
            {t('misc.fm_page_title')}
          </h1>
          <p style={{ margin: '6px 0 0', color: 'var(--mac-text-secondary)', fontSize: 'var(--mac-font-size-base)' }}>
            {t('misc.fm_page_subtitle')}
          </p>
        </div>

        <div style={{ display: 'flex', gap: 'var(--mac-spacing-2)', flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={() => setShowStatsModal(true)}>
            <BarChart3 size={16} />
            {t('misc.fm_btn_stats')}
          </Button>
          <Button variant="primary" onClick={() => setShowUploadModal(true)}>
            <Upload size={16} />
            {t('misc.fm_btn_upload')}
          </Button>
        </div>
      </div>

      <Card padding="small" shadow="small">
        <CardContent>
          <div style={filterGridStyles}>
            <div style={{ position: 'relative', minWidth: 0 }}>
              <Search
                aria-hidden="true"
                size={16}
                style={{
                  position: 'absolute',
                  left: '12px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--mac-text-tertiary)',
                  zIndex: 2
                }}
              />
              <Input
                aria-label={t('misc.fm_aria_search')}
                placeholder={t('misc.fm_placeholder_search')}
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                style={{ width: '100%', paddingLeft: '36px', boxSizing: 'border-box' }}
              />
            </div>
            <Select
              aria-label={t('misc.fm_aria_filter_type')}
              value={filters.fileType}
              onChange={(value) => handleFilterChange('fileType', value.target.value)}
              options={fileTypeOptions(t)}
            />
            <Select
              aria-label={t('misc.fm_aria_filter_permission')}
              value={filters.permission}
              onChange={(value) => handleFilterChange('permission', value.target.value)}
              options={permissionOptions(t)}
            />
            <Button variant="secondary" onClick={clearFilters}>
              {t('misc.fm_btn_clear')}
            </Button>
          </div>
        </CardContent>
      </Card>

      <div style={toolbarStyles}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <SegmentedControl
            value={viewMode}
            onChange={(v: unknown) => setViewMode(String(v) as 'grid' | 'list')}
            options={[
              { value: 'grid', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--mac-spacing-2)' }}><Grid size={14} />{t('misc.fm_view_grid')}</span> },
              { value: 'list', label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--mac-spacing-2)' }}><ListIcon size={14} />{t('misc.fm_view_list')}</span> }
            ]}
          />

          {selectedCount > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--mac-spacing-2)', color: 'var(--mac-text-secondary)' }}>
              <span style={{ fontSize: 'var(--mac-font-size-sm)' }}>{t('misc.fm_selected_count', { count: selectedCount })}</span>
              <Button size="small" variant="ghost" onClick={() => setSelectedFiles([])}>
                {t('misc.fm_btn_deselect')}
              </Button>
            </div>
          )}
        </div>

        <Tooltip decorativeHint content={t('misc.fm_title_refresh')}>
          <Button
            variant="ghost"
            size="small"
            onClick={loadFiles}
            aria-label={t('misc.fm_aria_refresh')}
            style={iconButtonStyle}
          >
            <RefreshCw size={16} aria-hidden="true" focusable="false" />
          </Button>
        </Tooltip>
      </div>

      {loading ? (
        <Card padding="small">
          <AppLoading title={t('misc.fm_loading_files')} />
        </Card>
      ) : files.length === 0 ? (
        <Card padding="small">
          <AppEmpty
            icon={File}
            title={t('misc.fm_empty_title')}
            description={t('misc.fm_empty_description')}
            action={<Button variant="primary" onClick={() => setShowUploadModal(true)}>{t('misc.fm_btn_upload_files')}</Button>}
          />
        </Card>
      ) : viewMode === 'grid' ? (
        renderFileGrid()
      ) : (
        renderFileList()
      )}

      <Dialog open={showUploadModal} onClose={() => setShowUploadModal(false)} maxWidth="sm">
        <DialogTitle style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--mac-spacing-3)' }}>
          <span>{t('misc.fm_dialog_upload_title')}</span>
          <Button
            variant="ghost"
            size="small"
            onClick={() => setShowUploadModal(false)}
            aria-label={t('misc.fm_aria_close_upload')}
            style={iconButtonStyle}
          >
            <X size={16} />
          </Button>
        </DialogTitle>
        <DialogContent>
          <div
            role="button"
            tabIndex={0}
            aria-label={t('misc.fm_aria_select_files')}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(event) => handleActivationKeyDown(event, () => fileInputRef.current?.click())}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 'var(--mac-spacing-2)',
              padding: '28px 18px',
              border: '1px dashed var(--mac-border)',
              borderRadius: 'var(--mac-radius-lg)',
              background: 'var(--mac-bg-secondary)',
              textAlign: 'center',
              cursor: 'pointer'
            }}
          >
            <UploadIcon size={32} style={{ color: 'var(--mac-text-tertiary)' }} />
            <strong style={{ color: 'var(--mac-text-primary)' }}>{t('misc.fm_upload_click_to_select')}</strong>
            <span style={{ color: 'var(--mac-text-secondary)', fontSize: 'var(--mac-font-size-sm)' }}>
              {t('misc.fm_upload_supported_types')}
            </span>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            aria-label={t('misc.fm_aria_files_input')}
            multiple
            onChange={handleFileUpload}
            style={{ display: 'none' }}
          />

          {uploading && (
            <div style={{ marginTop: 'var(--mac-spacing-4)', display: 'grid', gap: 'var(--mac-spacing-2)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 'var(--mac-font-size-sm)' }}>
                <span>{t('misc.fm_uploading_progress')}</span>
                <span>{Math.round(uploadProgress)}%</span>
              </div>
              <Progress value={uploadProgress} variant="primary" />
            </div>
          )}
        </DialogContent>
        <DialogActions>
          <Button variant="secondary" onClick={() => setShowUploadModal(false)}>
            {t('misc.cancel')}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={showStatsModal} onClose={() => setShowStatsModal(false)} maxWidth="md">
        <DialogTitle style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 'var(--mac-spacing-3)' }}>
          <span>{t('misc.fm_dialog_stats_title')}</span>
          <Button
            variant="ghost"
            size="small"
            onClick={() => setShowStatsModal(false)}
            aria-label={t('misc.fm_aria_close_stats')}
            style={iconButtonStyle}
          >
            <X size={16} />
          </Button>
        </DialogTitle>
        <DialogContent>
          {!stats ? (
            <AppLoading title={t('misc.fm_loading_stats')} />
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 'var(--mac-spacing-3)' }}>
              <Card padding="small" shadow="small">
                <CardHeader>
                  <CardTitle>{t('misc.fm_stat_total_files')}</CardTitle>
                  <CardDescription>{t('misc.fm_stat_total_files_desc')}</CardDescription>
                </CardHeader>
                <CardContent style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <strong style={{ fontSize: '26px' }}>{stats?.total_files || 0}</strong>
                  <File size={30} style={{ color: 'var(--mac-accent-blue)' }} />
                </CardContent>
              </Card>

              <Card padding="small" shadow="small">
                <CardHeader>
                  <CardTitle>{t('misc.fm_stat_total_size')}</CardTitle>
                  <CardDescription>{t('misc.fm_stat_total_size_desc')}</CardDescription>
                </CardHeader>
                <CardContent style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <strong style={{ fontSize: '26px' }}>{formatFileSize(stats?.total_size)}</strong>
                  <BarChart3 size={30} style={{ color: 'var(--mac-success)' }} />
                </CardContent>
              </Card>

              <Card padding="small" shadow="small">
                <CardHeader>
                  <CardTitle>{t('misc.fm_stat_by_type')}</CardTitle>
                </CardHeader>
                <CardContent style={{ display: 'grid', gap: 'var(--mac-spacing-2)' }}>
                  {Object.entries(stats?.files_by_type || {}).length === 0 ? (
                    <span style={{ color: 'var(--mac-text-secondary)' }}>{t('misc.no_data')}</span>
                  ) : (
                    Object.entries(stats?.files_by_type || {}).map(([type, count]) => (
                      <div key={type} style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--mac-spacing-3)' }}>
                        <span style={{ color: 'var(--mac-text-secondary)' }}>{fileTypeLabels(t)[type as FileTypeKey] || type}</span>
                        <strong>{count}</strong>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>

              <Card padding="small" shadow="small">
                <CardHeader>
                  <CardTitle>{t('misc.fm_stat_storage_usage')}</CardTitle>
                </CardHeader>
                <CardContent style={{ display: 'grid', gap: 'var(--mac-spacing-2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--mac-spacing-3)' }}>
                    <span style={{ color: 'var(--mac-text-secondary)' }}>{t('misc.fm_stat_storage_used')}</span>
                    <strong>{formatFileSize(stats?.storage_usage?.used_bytes || 0)}</strong>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 'var(--mac-spacing-3)' }}>
                    <span style={{ color: 'var(--mac-text-secondary)' }}>{t('misc.fm_stat_storage_max')}</span>
                    <strong>{formatFileSize(stats?.storage_usage?.max_bytes || 0)}</strong>
                  </div>
                  {stats?.storage_usage?.max_bytes && (
                    <Progress
                      value={(stats?.storage_usage?.used_bytes || 0) / stats?.storage_usage?.max_bytes * 100}
                      variant="primary"
                    />
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </DialogContent>
        <DialogActions>
          <Button variant="primary" onClick={() => setShowStatsModal(false)}>
            {t('misc.close')}
          </Button>
        </DialogActions>
      </Dialog>
      {/* P-013 fix: portal-mounted ConfirmDialog rendered once per panel */}
      {confirmDialog}
    </div>
  );
};

export default FileManager;
