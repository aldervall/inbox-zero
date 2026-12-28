"use client";

import { useLingui } from "@lingui/react/macro";
import { EmailAppIllustration } from "@/app/(app)/[emailAccountId]/onboarding/illustrations/EmailAppIllustration";
import { isImapProvider } from "@/utils/email/provider-types";
import { OnboardingFeatureStep } from "./OnboardingFeatureStep";

export function StepMailApp({
  provider,
  onNext,
}: {
  provider: string;
  onNext: () => void;
}) {
  const { t } = useLingui();

  return (
    <OnboardingFeatureStep
      illustration={<EmailAppIllustration />}
      title={t`Want a faster inbox too?`}
      description={
        isImapProvider(provider)
          ? t`Read, search, and send your email here. Your other email apps keep working as before, and your folders are the same in all of them.`
          : t`Inbox Zero works in Gmail or Outlook, so you don't need to switch. If you want, use our email app on web, desktop, iPhone, and Android.`
      }
      onNext={onNext}
    />
  );
}
