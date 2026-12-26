/** Where a signed-out visitor would write: a link to sign in and come back to this page. */
export function SignInPrompt({ signIn, to }: { signIn: string; to: string }) {
  return (
    <p className="muted sign-in-prompt">
      <a href={signIn}>Sign in</a> {to}
    </p>
  );
}
