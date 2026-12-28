"use client";

import { Trans } from "@lingui/react/macro";
import { Settings2Icon } from "lucide-react";
import { MutedText, PageHeading, TypographyP } from "@/components/Typography";
import { IconCircle } from "@/app/(app)/[emailAccountId]/onboarding/IconCircle";
import { SplitInboxIllustration } from "@/app/(app)/[emailAccountId]/onboarding/illustrations/SplitInboxIllustration";
import { OnboardingWrapper } from "@/app/(app)/[emailAccountId]/onboarding/OnboardingWrapper";
import { CategoriesSetup } from "@/app/(app)/[emailAccountId]/onboarding/OnboardingCategories";
import { isImapProvider } from "@/utils/email/provider-types";

export function StepLabels({
  emailAccountId,
  isAiConfigured,
  provider,
  onNext,
}: {
  isAiConfigured: boolean;
  emailAccountId: string;
  provider: string;
  onNext: () => void;
}) {
  return (
    <div className="relative">
      <div className="xl:pr-[50%]">
        <OnboardingWrapper className="py-0">
          <IconCircle size="lg" className="mx-auto">
            <Settings2Icon className="size-6" />
          </IconCircle>

          <div className="text-center mt-4">
            <PageHeading>
              <Trans>How do you want your inbox organized?</Trans>
            </PageHeading>
            <TypographyP className="mt-2 max-w-lg mx-auto">
              {isImapProvider(provider) ? (
                <Trans>
                  Choose where each kind of email goes. Folders also show up in
                  your other email apps, while labels only show here.
                </Trans>
              ) : (
                <Trans>
                  We'll use these labels to organize your inbox. You can add
                  custom labels and change them later.
                </Trans>
              )}
            </TypographyP>
            {!isAiConfigured && (
              <MutedText role="note" className="mx-auto mt-2 max-w-lg">
                <Trans>
                  AI isn't set up yet. Your choices are saved, and sorting
                  starts once an AI key is added.
                </Trans>
              </MutedText>
            )}
          </div>

          <CategoriesSetup
            emailAccountId={emailAccountId}
            provider={provider}
            onNext={onNext}
          />
        </OnboardingWrapper>
      </div>

      <div className="fixed top-0 right-0 w-1/2 h-screen bg-card items-center justify-center hidden xl:flex px-10">
        <SplitInboxIllustration />
      </div>
    </div>
  );
}
