import { KeyRound, RectangleEllipsis, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import type { IntegrationAuthUiProps } from '@core/features/integrations/api/browser/integration-auth-ui';
import {
  IntegrationAuthMethodPicker,
  type IntegrationAuthMethodOption,
} from '@core/features/integrations/contributions/browser/integration-auth-method-picker';
import { DeviceSignIn } from '../../browser/device-sign-in';
import { IntegrationSetupForm } from '../../browser/integration-setup-modal';

type StandardIntegrationAuthProps = IntegrationAuthUiProps & {
  /** Retained for caller compatibility; unused when Emdash OAuth is disabled. */
  oauthIcon?: LucideIcon;
  /** Provider-specific options, listed before device sign-in and token form. */
  extraMethods?: IntegrationAuthMethodOption[];
};

/**
 * Offers the integration's local authentication methods: provider-specific extras,
 * device sign-in (`oauth-device`), and its token form (`form`).
 */
export function StandardIntegrationAuth({
  metadata,
  accountId,
  displayName,
  onSuccess,
  onClose,
  extraMethods = [],
}: StandardIntegrationAuthProps) {
  const [view, setView] = useState<'choose' | 'form' | 'device'>('choose');
  /** Errors belong to the most recent attempt; trying another method hides them. */
  const [attemptedMethodId, setAttemptedMethodId] = useState<string>();
  const hasMethod = (kind: string) => metadata.auth.methods.some((method) => method.kind === kind);

  if (view === 'device') {
    return (
      <DeviceSignIn
        integrationId={metadata.id}
        providerName={metadata.name}
        accountId={accountId}
        onSuccess={onSuccess}
        onBack={() => setView('choose')}
      />
    );
  }

  if (view === 'form') {
    return (
      <IntegrationSetupForm
        integration={metadata.id}
        metadata={metadata}
        accountId={accountId}
        displayName={displayName}
        onSuccess={onSuccess}
        onClose={onClose}
      />
    );
  }

  const methods: IntegrationAuthMethodOption[] = [
    ...extraMethods,
    ...(hasMethod('oauth-device')
      ? [
          {
            id: 'device_flow',
            icon: RectangleEllipsis,
            title: 'Use device flow',
            description: `Connect ${metadata.name} on this device with a one-time code`,
            onSelect: () => setView('device'),
          },
        ]
      : []),
    ...(hasMethod('form')
      ? [
          {
            id: 'form',
            icon: KeyRound,
            title: 'Use an access token',
            description: 'Self-hosted instances, or a token you already have',
            onSelect: () => setView('form'),
          },
        ]
      : []),
  ];

  return (
    <IntegrationAuthMethodPicker
      methods={methods.map((method) => ({
        ...method,
        error: method.id === attemptedMethodId ? method.error : undefined,
        onSelect: () => {
          setAttemptedMethodId(method.id);
          method.onSelect();
        },
      }))}
      onClose={onClose}
    />
  );
}
