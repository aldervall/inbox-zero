import {
  isImapProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";

/** Whether messages live in folders, rather than carrying labels like Gmail. */
export function hasMailFolders(provider: string | null | undefined) {
  return isMicrosoftProvider(provider) || isImapProvider(provider);
}
