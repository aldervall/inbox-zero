import { simpleParser } from "mailparser";
import { describe, expect, it } from "vitest";
import { buildOutgoingMail } from "@/utils/imap/mail";
import { formatSender } from "@/utils/imap/sender";

const email = "anna@example.com";

describe("formatSender", () => {
  it.each([
    ["Anna Åkesson", "Anna Åkesson"],
    ["Åkesson, Anna (Work)", "Åkesson, Anna (Work)"],
    ['Anna "Ann" Berg', "Anna Ann Berg"],
    ["渡辺 杏", "渡辺 杏"],
  ])("sends %s as the sender name", async (name, expected) => {
    const mail = await send(name);
    expect(mail.from?.value).toEqual([{ name: expected, address: email }]);
  });

  it.each([
    null,
    "",
    "  ",
    "anna",
    "Anna",
    "other@example.com",
  ])("sends only the address for the name %j", (name) => {
    expect(formatSender(name, email)).toBe(email);
  });

  it.each([
    "Eve\r\nBcc: victim@example.org",
    "Eve\u2028Bcc: victim",
    'Eve" <eve@example.org>, "x',
  ])("cannot add a header or an address with %j", async (name) => {
    const mail = await send(name);
    expect(mail.headers.has("bcc")).toBe(false);
    expect(mail.from?.value.map((from) => from.address)).toEqual([email]);
  });
});

async function send(name: string) {
  return simpleParser(
    await buildOutgoingMail({
      from: formatSender(name, email),
      to: "bo@example.com",
      subject: "Hi",
      messageHtml: "<p>Hi</p>",
    }),
  );
}
