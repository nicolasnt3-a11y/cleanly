/** Modèles proposés dans les paramètres. Le premier de chaque liste est le défaut du main (services/ai). */
import type { AiProvider } from '../../../../shared/types';

export const PROVIDER_LABEL: Record<AiProvider, string> = { anthropic: 'Claude', openai: 'ChatGPT', google: 'Gemini' };

export const MODEL_OPTIONS: Record<AiProvider, Array<{ id: string; label: string }>> = {
  anthropic: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 — recommandé' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 — plus rapide' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 — le plus économique' },
  ],
  openai: [
    { id: 'gpt-5.5', label: 'GPT-5.5 — recommandé' },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 mini — plus économique' },
  ],
  google: [
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen — recommandé' },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon — plus approfondi' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash — le plus économique' },
  ],
};

export function defaultModel(provider: AiProvider): string {
  return MODEL_OPTIONS[provider][0]!.id;
}
