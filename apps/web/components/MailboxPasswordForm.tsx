"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Trans, useLingui } from "@lingui/react/macro";
import { useAction } from "next-safe-action/hooks";
import { useForm } from "react-hook-form";
import { Input } from "@/components/Input";
import { toastError } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { connectMailboxAction } from "@/utils/actions/imap";
import {
  mailboxCredentialsBody,
  type MailboxCredentialsBody,
} from "@/utils/actions/imap.validation";
import { getActionErrorMessage } from "@/utils/error";
import { redirectToSafeUrl } from "@/utils/redirect";

/** Connects a mailbox by password. Pass `email` to reconnect that mailbox. */
export function MailboxPasswordForm({
  email,
  nextPath = "/accounts?success=account_created_and_linked",
}: {
  email?: string;
  nextPath?: string;
}) {
  const { t } = useLingui();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<MailboxCredentialsBody>({
    resolver: zodResolver(mailboxCredentialsBody),
    values: { email: email ?? "", password: "" },
    resetOptions: { keepDirtyValues: true },
  });
  const { execute, isExecuting, hasSucceeded } = useAction(
    connectMailboxAction,
    {
      onSuccess: ({ data }) => {
        redirectToSafeUrl(
          data?.isNewMailbox ? nextPath : "/accounts?success=tokens_updated",
        );
      },
      onError: (error) => {
        toastError({
          title: t`Could not connect the mailbox`,
          description: getActionErrorMessage(error.error),
        });
      },
    },
  );

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={handleSubmit((values) => execute(values))}
    >
      <Input
        type="email"
        name="email"
        label={t`Email`}
        registerProps={{
          ...register("email"),
          autoComplete: "username",
          readOnly: !!email,
        }}
        error={errors.email}
      />
      <Input
        type="password"
        name="password"
        label={t`Password`}
        registerProps={{
          ...register("password"),
          autoComplete: "current-password",
        }}
        error={errors.password}
      />
      <Button type="submit" loading={isExecuting || hasSucceeded}>
        <Trans>Connect mailbox</Trans>
      </Button>
    </form>
  );
}
