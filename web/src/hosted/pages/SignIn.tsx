import { useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound, LogIn, Mail, MailCheck, UserPlus } from "lucide-react";
import Layout from "@/components/Layout";
import { Alert } from "@/components/ui/alert";
import { IconActionButton } from "@/components/ui/button";
import { errorText } from "@/i18n/errors";
import { useHostedSession } from "../session";
import { EmailCodeForm, Row, Rows, Section } from "../ui";

/** Sign-in and sign-up. Email and email-free accounts get equal weight; both
 * start with a passkey, and an address is attached right after. */
export default function SignIn() {
  const { t } = useTranslation();
  const { ended, register, signInWithPasskey, requestEmailCode, signInWithEmailCode } = useHostedSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [emailSignIn, setEmailSignIn] = useState(false);

  async function run(work: () => Promise<void>) {
    setError(null);
    setBusy(true);
    try {
      await work();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const action = (label: string, icon: React.ReactNode, work: () => Promise<void>) => (
    <IconActionButton label={label} tooltipAlign="end" disabled={busy} onClick={() => void run(work)}>
      {icon}
    </IconActionButton>
  );

  return (
    <Layout variant="auth" title={t("hosted.signIn.title")}>
      <p className="mb-6 text-sm text-xn-text-secondary">{t("hosted.signIn.intro")}</p>
      {ended && (
        <Alert as="output" tone="info" className="mb-6">
          {t(`hosted.signIn.ended.${ended}`)}
        </Alert>
      )}
      {error && (
        <Alert role="alert" tone="error" className="mb-6">
          {error}
        </Alert>
      )}
      <Section title={t("hosted.signIn.createHeading")}>
        <Rows label={t("hosted.signIn.createHeading")}>
          <Row
            icon={Mail}
            title={t("hosted.signIn.withEmail")}
            meta={t("hosted.signIn.withEmailMeta")}
            actions={action(t("hosted.signIn.createWithEmail"), <UserPlus aria-hidden="true" />, () => register(true))}
          />
          <Row
            icon={KeyRound}
            title={t("hosted.signIn.withoutEmail")}
            meta={t("hosted.signIn.withoutEmailMeta")}
            actions={action(t("hosted.signIn.createWithoutEmail"), <UserPlus aria-hidden="true" />, () =>
              register(false),
            )}
          />
        </Rows>
      </Section>
      <Section title={t("hosted.signIn.signInHeading")}>
        <Rows label={t("hosted.signIn.signInHeading")}>
          <Row
            icon={KeyRound}
            title={t("hosted.signIn.passkey")}
            meta={t("hosted.signIn.passkeyMeta")}
            actions={action(t("hosted.signIn.signInWithPasskey"), <LogIn aria-hidden="true" />, signInWithPasskey)}
          />
          <Row
            icon={MailCheck}
            title={t("hosted.signIn.emailCode")}
            meta={t("hosted.signIn.emailCodeMeta")}
            actions={
              <IconActionButton
                label={t("hosted.signIn.signInWithEmail")}
                tooltipAlign="end"
                aria-expanded={emailSignIn}
                onClick={() => setEmailSignIn((open) => !open)}
              >
                <Mail aria-hidden="true" />
              </IconActionButton>
            }
          />
        </Rows>
        {emailSignIn && (
          <EmailCodeForm
            idPrefix="sign-in"
            requestLabel={t("hosted.email.send")}
            request={requestEmailCode}
            verify={signInWithEmailCode}
          />
        )}
      </Section>
      <Section title={t("hosted.recovery.emailHeading")}>
        <p className="m-0 text-sm text-xn-text-secondary">{t("hosted.recovery.emailExplained")}</p>
      </Section>
    </Layout>
  );
}
