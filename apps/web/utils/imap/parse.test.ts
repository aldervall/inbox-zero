import { describe, expect, it } from "vitest";
import { withoutBcc } from "@/utils/imap/mail";
import {
  findPreviewPart,
  parseSource,
  previewText,
  structureHasAttachment,
  toContent,
} from "@/utils/imap/parse";

describe("previewText", () => {
  it("decodes a legacy charset cut off mid message", async () => {
    const text = await previewText(
      {
        part: "1",
        contentType: "text/plain",
        charset: "iso-8859-1",
        encoding: "8bit",
      },
      Buffer.from("Hej på dig, räk", "latin1"),
    );
    expect(text).toBe("Hej på dig, räk");
  });

  it("shows readable text for a message that only has HTML", async () => {
    const text = await previewText(
      { part: "1", contentType: "text/html", encoding: "quoted-printable" },
      Buffer.from("<style>p{color:red}</style><p>Din order =C3=A4r klar</p>"),
    );
    expect(text).toBe("Din order är klar");
  });

  it("cannot be tricked into extra headers by the declared charset", async () => {
    const text = await previewText(
      {
        part: "1",
        contentType: "text/plain",
        charset: 'utf-8"\r\nX: y\r\n\r\nInjected',
      },
      Buffer.from("Body"),
    );
    expect(text).toBe("Body");
  });
});

describe("message structure", () => {
  it("previews the text and sees the attachment of a mixed message", () => {
    const structure = {
      type: "multipart/mixed",
      childNodes: [
        { part: "1", type: "text/html" },
        { part: "2", type: "text/plain", disposition: "attachment" },
      ],
    };
    expect(findPreviewPart(structure)?.part).toBe("1");
    expect(structureHasAttachment(structure)).toBe(true);
  });

  it("does not count an image shown in the text as an attachment", () => {
    expect(
      structureHasAttachment({
        type: "multipart/related",
        childNodes: [
          { part: "1", type: "text/html" },
          {
            part: "2",
            type: "image/png",
            id: "<logo>",
            disposition: "inline",
            dispositionParameters: { filename: "logo.png" },
          },
        ],
      }),
    ).toBe(false);
  });
});

it("reads calendar invitations", async () => {
  const mail = await parseSource(
    Buffer.from(
      [
        "Content-Type: multipart/alternative; boundary=x",
        "",
        "--x",
        "Content-Type: text/plain",
        "",
        "Meeting",
        "--x",
        "Content-Type: text/calendar; method=REQUEST",
        "",
        "BEGIN:VCALENDAR",
        "END:VCALENDAR",
        "--x--",
      ].join("\r\n"),
    ),
  );
  expect(toContent(mail).calendarContent).toContain("BEGIN:VCALENDAR");
});

describe("withoutBcc", () => {
  it("removes a folded Bcc header and nothing else", () => {
    const raw = Buffer.from(
      "To: a@x.org\r\nBCC: b@x.org,\r\n c@x.org\r\nSubject: Å\r\n\r\nBcc: in the text\r\n",
    );
    expect(withoutBcc(raw).toString()).toBe(
      "To: a@x.org\r\nSubject: Å\r\n\r\nBcc: in the text\r\n",
    );
  });

  it("removes a Bcc header in first or last place", () => {
    expect(
      withoutBcc(
        Buffer.from("Bcc: b@x.org\r\nTo: a\r\nBcc: c\r\n\r\nx"),
      ).toString(),
    ).toBe("To: a\r\n\r\nx");
  });
});
