import { z } from 'zod';

// `text` is the already-transcribed command. Speech-to-text itself happens client-side
// (e.g. the browser's Web Speech API) for this MVP — see the README's Phase 6 section
// on where an audio-upload + server-side STT provider would plug into this instead.
export const voiceCommandSchema = z.object({
  text: z.string().trim().min(1).max(300),
});
export type VoiceCommandInput = z.infer<typeof voiceCommandSchema>;

export const voiceConfirmSchema = z.object({
  confirmationToken: z.string().min(10),
});
export type VoiceConfirmInput = z.infer<typeof voiceConfirmSchema>;
