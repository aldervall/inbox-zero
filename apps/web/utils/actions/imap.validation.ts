import { z } from "zod";

export const mailboxCredentialsBody = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Enter a valid email address")
    .max(320),
  // Never trimmed: spaces can be part of a mailbox password.
  password: z.string().min(1, "Password is required").max(512),
});
export type MailboxCredentialsBody = z.infer<typeof mailboxCredentialsBody>;
