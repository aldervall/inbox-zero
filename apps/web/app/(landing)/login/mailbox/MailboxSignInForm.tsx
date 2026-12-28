"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useAction } from "next-safe-action/hooks";
import Link from "next/link";
import { useForm } from "react-hook-form";
import { Input } from "@/components/Input";
import { Button } from "@/components/ui/button";
import { signInWithMailboxAction } from "@/utils/actions/imap";
import {
  mailboxCredentialsBody,
  type MailboxCredentialsBody,
} from "@/utils/actions/imap.validation";
import { getActionErrorMessage } from "@/utils/error";
import { buildRedirectUrl, redirectToSafeUrl } from "@/utils/redirect";

export function MailboxSignInForm({ callbackURL }: { callbackURL: string }) {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<MailboxCredentialsBody>({
    resolver: zodResolver(mailboxCredentialsBody),
    defaultValues: { email: "", password: "" },
  });
  const { execute, isExecuting, hasSucceeded, hasErrored, result } = useAction(
    signInWithMailboxAction,
    { onSuccess: () => redirectToSafeUrl(callbackURL) },
  );

  return (
    <form
      className="space-y-6"
      onSubmit={handleSubmit((values) => execute(values))}
    >
      <div className="space-y-2 text-center">
        <h1 className="font-title text-2xl">Sign in with email and password</h1>
        <p className="text-sm text-muted-foreground">
          Use the same address and password as in your mail app.
        </p>
      </div>
      <Input
        type="email"
        name="email"
        label="Email"
        registerProps={{ ...register("email"), autoComplete: "username" }}
        error={errors.email}
      />
      <Input
        type="password"
        name="password"
        label="Password"
        registerProps={{
          ...register("password"),
          autoComplete: "current-password",
        }}
        error={errors.password}
      />
      {hasErrored && (
        <p role="alert" className="text-sm text-destructive">
          {getActionErrorMessage(result)}
        </p>
      )}
      <Button
        className="w-full"
        type="submit"
        loading={isExecuting || hasSucceeded}
      >
        Sign in
      </Button>
      <Button className="w-full" variant="ghost" asChild>
        <Link href={buildRedirectUrl("/login", { next: callbackURL })}>
          Back
        </Link>
      </Button>
    </form>
  );
}
