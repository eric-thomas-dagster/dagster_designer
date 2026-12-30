import type { AiProvidersStatus } from '@/services/api';
import { ProgramSignInButton } from './ProgramSignInButton';

/** Claude's own sign-in, where only Claude will do. */
export function ClaudeSignInButton({ onSignedIn }: { onSignedIn: (next: AiProvidersStatus) => void }) {
  return <ProgramSignInButton program="claude" onSignedIn={onSignedIn} />;
}
