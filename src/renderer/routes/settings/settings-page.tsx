import { PanelShell } from '@renderer/components/desktop-kit/panel/panel-shell'
import { useOperatorSession } from '@renderer/lib/operator-auth'
import { transport } from '@renderer/lib/transport'
import { cn } from '@renderer/lib/utils'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate, useParams } from 'react-router'
import { findCard, NAS_SETTINGS_CARD, SETTINGS_CARDS } from './card-registry'
import { SettingsCard } from './cards/settings-card'

export function SettingsPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const visible = /^\/settings(?:\/|$)/.test(location.pathname)
  const { cardId } = useParams<{ cardId: string }>()
  const isSynology = useOperatorSession(
    (session) =>
      session.status?.mode === 'synologyDsm' &&
      session.status.nasCapabilities?.settings === true
  )
  const cards = isSynology
    ? [...SETTINGS_CARDS, NAS_SETTINGS_CARD]
    : SETTINGS_CARDS
  const activeCard = findCard(cardId, cards)
  const lastRowStart = (columns: number) =>
    Math.floor((cards.length - 1) / columns) * columns

  const closeDialog = () => {
    if (location.state?.fromMediaParser === true) navigate(-1)
    else navigate('/settings')
  }

  return (
    <PanelShell
      title={t('settings.title')}
      contentClassName="@container/settings min-w-0"
    >
      <div
        data-slot="settings-grid"
        className="grid min-h-0 flex-1 grid-cols-1 content-start items-stretch overflow-y-auto border-t-[0.5px] px-2 py-2 min-[914px]:content-stretch @min-[400px]/settings:grid-cols-2 @min-[400px]/settings:px-6 @min-[400px]/settings:py-4 @min-[600px]/settings:grid-cols-3"
      >
        {cards.map((card, index) => (
          <SettingsCard
            key={card.id}
            icon={card.icon}
            labelKey={card.labelKey}
            descKey={
              card.id === 'general' && transport.platform === 'web'
                ? 'settings.general.inAppNotificationsDesc'
                : card.descKey
            }
            onClick={() => navigate(`/settings/${card.id}`)}
            className={cn(
              'border-border',
              index < lastRowStart(1) && 'border-b-[0.5px]',
              index >= lastRowStart(2) && '@min-[400px]/settings:border-b-0',
              index < lastRowStart(3)
                ? '@min-[600px]/settings:border-b-[0.5px]'
                : '@min-[600px]/settings:border-b-0'
            )}
          />
        ))}
      </div>
      {activeCard && (
        <activeCard.Dialog
          open={visible}
          onClose={closeDialog}
          focusMedia={
            activeCard.id === 'integration' &&
            location.hash === '#integration-media'
          }
          focusFfmpeg={
            activeCard.id === 'integration' &&
            location.hash === '#integration-ffmpeg'
          }
          labelKey={activeCard.labelKey}
          descKey={activeCard.descKey}
        />
      )}
    </PanelShell>
  )
}
