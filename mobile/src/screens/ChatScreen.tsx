import { ChatPanel } from "../ChatPanel";

/**
 * The chat tab, unchanged.
 *
 * A pass-through, and deliberately nothing more: `ChatPanel` and its Groq client
 * were left exactly as they were when the health tab was added, so nothing about
 * the typed conversation moved. This file exists to give the tab the same
 * screen-shaped entry point the health screens have — `screens/` is where a tab
 * begins — rather than to wrap the panel in anything.
 *
 * It is also where the chat screen would pick up the theme if the tokens are ever
 * taken through it. Today it does not: the panel still draws its own dark
 * literals, which is why the shell keeps the chat tab dark in both themes.
 */
export function ChatScreen() {
  return <ChatPanel />;
}
