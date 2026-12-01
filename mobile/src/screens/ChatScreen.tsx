import { ChatPanel } from "../ChatPanel";

/**
 * The chat tab.
 *
 * A pass-through, and deliberately nothing more: `ChatPanel` owns the Groq
 * client and the transcript. This file exists to give the tab the same
 * screen-shaped entry point the health screens have — `screens/` is where a tab
 * begins — and to carry the two things the panel needs from the shell: a way to
 * send somebody to the Voice tab, or to Health, from the welcome screen.
 */
export function ChatScreen({
  onOpenVoice,
  onOpenHealth,
}: {
  onOpenVoice?: () => void;
  onOpenHealth?: () => void;
}) {
  return <ChatPanel onOpenVoice={onOpenVoice} onOpenHealth={onOpenHealth} />;
}
