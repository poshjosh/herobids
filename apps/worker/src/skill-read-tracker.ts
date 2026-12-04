// Which skills `read_skill` or `set_focus_skill` already returned in the conversation now running. The hybrid scout and
// the judge are separate conversations, so a read in one is not in the other's history and must not count there.
export interface SkillReadTracker {
  hasRead: (skillId: string) => boolean;
  markRead: (skillId: string) => void;
  /** Forget every read: call when a new conversation (a run's scout, or its judge) starts. */
  startConversation: () => void;
}
export function createSkillReadTracker(): SkillReadTracker {
  const read = new Set<string>();
  return {
    hasRead: (skillId) => read.has(skillId),
    markRead: (skillId) => { read.add(skillId); },
    startConversation: () => { read.clear(); },
  };
}
