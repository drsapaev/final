import { useSearchParams, useNavigate } from 'react-router-dom';
import type { CSSProperties } from 'react';
import {
  Box, Card, CardContent, Typography, Button, Alert,
} from '../components/ui/macos';
import { XCircle as CancelIcon, Home as HomeIcon, Headset as SupportIcon } from 'lucide-react';
import { useTranslation } from '../i18n/useTranslation';
import auth from '../stores/auth';
import { getRouteForProfile, hasRouteAccess, roleToRoute } from '../constants/routes';
import { tokenManager } from '../utils/tokenManager';

const SUPPORT_TELEGRAM_HANDLE = '@clinic_support';
const SUPPORT_TELEGRAM_URL = 'https://t.me/clinic_support';

const pageStyle: CSSProperties = {
  maxWidth: 960,
  margin: '32px auto',
  padding: '0 16px 40px',
};

const statusCardStyle: CSSProperties = {
  marginBottom: 16,
  borderColor: 'var(--mac-warning-border, color-mix(in srgb, var(--mac-warning), transparent 64%))',
  background: 'var(--mac-warning-bg)',
};

const statusContentStyle: CSSProperties = {
  textAlign: 'center',
  padding: '32px 16px',
};

const cancelIconStyle: CSSProperties = {
  width: 80,
  height: 80,
  color: 'var(--mac-warning)',
  marginBottom: 8,
};

const detailGridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
  gap: 12,
};

const detailItemStyle = {
  border: '1px solid var(--mac-border)',
  borderRadius: 'var(--mac-radius-md)',
  padding: 12,
};

const actionGridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
  gap: 12,
  marginTop: 8,
};

// This public callback only chooses a navigation hint. The destination's
// existing RouteAccessBoundary and backend authorization remain authoritative.
function getReturnRoute(language: string): string {
  const publicHome = language === 'ru' ? '/ru' : '/';
  const { token, profile } = auth.getState();
  if (!token || !profile || !tokenManager.isTokenValid()) return publicHome;

  const routeProfile = profile as Record<string, unknown>;
  const cashierRoute = roleToRoute('cashier');
  if (hasRouteAccess(routeProfile, cashierRoute)) return cashierRoute;

  const roleHome = getRouteForProfile(routeProfile);
  return hasRouteAccess(routeProfile, roleHome) ? roleHome : publicHome;
}

const PaymentCancel = () => {
  const { t: rawT, language } = useTranslation();
  const t = rawT;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  // Получаем параметры из URL
  const paymentId = searchParams.get('payment_id');
  const reason = searchParams.get('reason');
  const error = searchParams.get('error');

  const returnRoute = getReturnRoute(language);
  const isCashierReturn = returnRoute === roleToRoute('cashier');
  const handleReturn = () => {
    // Re-read session state in case it changed while the callback was open.
    navigate(getReturnRoute(language));
  };

  const handleContactSupport = () => {
    // Открываем существующий официальный Telegram-канал поддержки из landing/contact copy.
    window.location.assign(SUPPORT_TELEGRAM_URL);
  };

  const getReason = () => {
    const reasons = {
      'user_cancelled': t('misc.pc_vy_otmenili_platezh'),
      'timeout': t('misc.pc_vremya_ozhidaniya_isteklo'),
      'insufficient_funds': t('misc.pc_nedostatochno_sredstv'),
      'card_declined': t('misc.pc_karta_otklonena'),
      'technical_error': t('misc.pc_tehnicheskaya_oshibka'),
      'provider_error': t('misc.pc_oshibka_platezhnoy_sistemy')
    };

    return (reason && reasons[reason as keyof typeof reasons]) || t('misc.pc_platezh_byl_otmenen_ili_ne_p');
  };

  return (
    <main style={pageStyle} aria-labelledby="payment-cancel-title">
      {/* Заголовок */}
      <Card
        style={statusCardStyle}
        role="alert"
        aria-live="assertive"
        aria-labelledby="payment-cancel-title"
        aria-describedby="payment-cancel-reason">
        <CardContent style={statusContentStyle}>
          <CancelIcon style={cancelIconStyle} aria-hidden="true" />
          <Typography id="payment-cancel-title" variant="h4" color="warning" gutterBottom>
            Платеж не завершен
          </Typography>
          {/* CC-5 (UI color-contrast track): the status card carries the
              warning TINT background (var(--mac-warning-bg)); MUI
              textSecondary resolved to #8e8e93 on it — 1.59:1 in dark
              (axe color-contrast, e2e/a11y-baseline.json payment-cancel:dark).
              Primary ink flips with the theme and passes on the tint in both. */}
          <Typography
            id="payment-cancel-reason"
            variant="h6"
            style={{ color: 'var(--mac-text-primary)' }}>
            {getReason()}
          </Typography>
        </CardContent>
      </Card>

      {/* Информация об ошибке */}
      {error &&
      <Alert severity="error" role="alert" style={{ marginBottom: 12 }}>
          <Typography variant="body1" style={{ fontWeight: 'var(--mac-font-weight-semibold)' }}>
            Детали ошибки:
          </Typography>
          <Typography variant="body2">
            {error}
          </Typography>
        </Alert>
      }

      {/* Информация о платеже */}
      {paymentId &&
      <Card style={{ marginBottom: 16 }}>
          <CardContent>
            <Typography variant="h6" gutterBottom>
              Информация о платеже
            </Typography>
            <div style={detailGridStyle}>
              <div style={detailItemStyle}>
                <Typography variant="body2" color="textSecondary">{t('misc.pc_nomer_platezha')}</Typography>
                <Typography variant="h6">#{paymentId}</Typography>
              </div>
            </div>
          </CardContent>
        </Card>
      }

      {/* Рекомендации */}
      <Card style={{ marginBottom: 16 }}>
        <CardContent>
          <Typography variant="h6" gutterBottom>
            Что делать дальше?
          </Typography>
          <Box style={{ marginTop: 8 }}>
            <Typography variant="body1" paragraph>
              • Проверьте баланс на карте или счете
            </Typography>
            <Typography variant="body1" paragraph>
              • Убедитесь в правильности введенных данных
            </Typography>
            <Typography variant="body1" paragraph>
              • Попробуйте использовать другой способ оплаты
            </Typography>
            <Typography variant="body1" paragraph>
              • Обратитесь в клинику через официальный канал поддержки при повторных ошибках
            </Typography>
          </Box>
        </CardContent>
      </Card>

      {/* Действия */}
      <Card>
        <CardContent>
          <Typography variant="h6" gutterBottom>
            Доступные действия
          </Typography>
          <div style={actionGridStyle}>
            <Button onClick={handleReturn}>
              {!isCashierReturn && <HomeIcon style={{ marginRight: 8 }} aria-hidden="true" />}
              {t(isCashierReturn ? 'nav.cashier' : 'misc.ps_go_home')}
            </Button>
            <Button variant="outline" onClick={handleContactSupport}><SupportIcon style={{ marginRight: 8 }} />{t('misc.pc_svyazatsya_v_telegram')}</Button>
            {isCashierReturn &&
              <Button variant="outline" onClick={() => navigate(language === 'ru' ? '/ru' : '/')}><HomeIcon style={{ marginRight: 8 }} aria-hidden="true" />{t('misc.ps_go_home')}</Button>
            }
          </div>
        </CardContent>
      </Card>

      {/* Контактная информация */}
      <Box style={{ marginTop: 16, textAlign: 'center' }}>
        <Typography variant="body2" color="textSecondary" paragraph>
          Официальный канал поддержки: {SUPPORT_TELEGRAM_HANDLE}
        </Typography>
        <Typography variant="body2" color="textSecondary">
          Контакты клиники также доступны на главной странице.
        </Typography>
      </Box>
    </main>);

};

export default PaymentCancel;
