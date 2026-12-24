// Share 076: character bindings inherit preset text and override only module enabled flags.
import {applyPresetModuleOverrides} from "./preset-module-overrides";
import { loadCharacters, saveCharacters } from "./character-storage";
import { scopeUserIdentity, isUserKnowledgeLevel, userKnowledgeLevel } from "./user-knowledge";
import type {
    GenerationParameterKey,
    PresetConfig,
    WorldBookConfig,
    WorldBookEntry,
    RegexConfig,
    RegexRule,
    ApiConfig,
    VoiceApiConfig,
    ImageGenerationSettings,
    OpenAiImagePreset,
    BindingConfig,
    BindingSlot,
    CharacterBinding,
    Prompt,
    PromptOrderEntry,
} from "./settings-types";
import type { UserIdentity } from "@/components/settings/user-identity";
import { createBuiltinPreset, BUILTIN_PRESET_VERSION, repairBuiltinChatImmersion } from "./builtin-preset";
import {
    NOVELAI_DEFAULT_MODEL,
    NOVELAI_DEFAULT_NOISE_SCHEDULE,
    NOVELAI_DEFAULT_RESOLUTION,
    NOVELAI_DEFAULT_SAMPLER,
    NOVELAI_DEFAULT_SCALE,
    NOVELAI_DEFAULT_STEPS,
    normalizeNovelAiModel,
    normalizeNovelAiNoiseSchedule,
    normalizeNovelAiResolution,
    normalizeNovelAiSampler,
    normalizeNovelAiScale,
    normalizeNovelAiSteps,
} from "./novelai-image-config";
import { areTagsEqual, normalizePromptScopeTags, normalizeTags } from "./content-tag-utils";
import {
    readPresetsCache, writePresetsCache,
    writePresetsCacheAsync,
    readWorldBooksCache, writeWorldBooksCache,
    readRegexesCache, writeRegexesCache,
    hydrateSettingsDb,
} from "./settings-db";
import { kvGet, kvSet, kvRemove, registerKvMigration } from "./kv-db";
import { isGenerationParameterKey } from "./generation-parameters";
import { getActiveImageGenerationBindingId, getImageGenerationBindingOptions } from "./image-generation-binding";

// --- Unsupported import format detection ---
export const UNSUPPORTED_IMPORT_FORMAT = "UNSUPPORTED_IMPORT_FORMAT";

/** Preset fingerprint fields never present in our exports. (酒馆预设已支持解析导入，不再拦截) */
const UNSUPPORTED_PRESET_FIELDS: string[] = [];

function isUnsupportedPresetFormat(obj: Record<string, unknown>): boolean {
    return UNSUPPORTED_PRESET_FIELDS.some(f => f in obj);
}

/** World book shapes with unsupported root/entry fields. (酒馆世界书已支持解析导入，不再拦截) */
function isUnsupportedWorldBookFormat(_obj: Record<string, unknown>): boolean {
    return false;
}

// --- Keys ---
const API_CONFIGS_KEY = "ai_phone_api_configs_v1";
const VOICE_CONFIGS_KEY = "ai_phone_voice_configs_v1";
const IMAGE_GENERATION_SETTINGS_KEY = "ai_phone_image_generation_settings_v1";
const BINDINGS_KEY = "ai_phone_bindings_v1";
const FOLLOW_UP_CONFIG_KEY = "ai_phone_follow_up_config_v1";
const CHAT_SEND_CONFIG_KEY = "ai_phone_chat_send_config_v1";
const USER_IDENTITIES_KEY = "ai_phone_user_identities_v1";

// Legacy key for migration
const LEGACY_OVERRIDES_KEY = "ai_phone_char_settings_v1";
registerKvMigration(API_CONFIGS_KEY);
registerKvMigration(VOICE_CONFIGS_KEY);
registerKvMigration(IMAGE_GENERATION_SETTINGS_KEY);
registerKvMigration(BINDINGS_KEY);
registerKvMigration(FOLLOW_UP_CONFIG_KEY);
registerKvMigration(CHAT_SEND_CONFIG_KEY);
registerKvMigration(USER_IDENTITIES_KEY);
registerKvMigration(LEGACY_OVERRIDES_KEY);

// --- Helpers ---
function generateId(prefix: string) {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function getNow() {
    return Date.now();
}

const CUSTOM_APP_PROMPT_IDENTIFIER_PREFIX = "custom_app_";
const CUSTOM_APP_PROMPT_IDENTIFIER_SEGMENT = "_prompt_";

function isCustomAppPromptIdentifier(identifier: unknown): identifier is string {
    return typeof identifier === "string"
        && identifier.startsWith(CUSTOM_APP_PROMPT_IDENTIFIER_PREFIX)
        && identifier.includes(CUSTOM_APP_PROMPT_IDENTIFIER_SEGMENT);
}

function collectCustomAppPresetPrompts(preset: PresetConfig | null | undefined): Prompt[] {
    if (!preset) return [];
    const seen = new Set<string>();
    const prompts: Prompt[] = [];
    for (const prompt of preset.prompts ?? []) {
        if (!isCustomAppPromptIdentifier(prompt.identifier) || seen.has(prompt.identifier)) continue;
        seen.add(prompt.identifier);
        prompts.push(prompt);
    }
    return prompts;
}

function collectCustomAppPromptOrder(
    preset: PresetConfig,
    customPromptIds: Set<string>,
    customPrompts: Prompt[],
): PromptOrderEntry[] {
    const seen = new Set<string>();
    const entries: PromptOrderEntry[] = [];
    for (const entry of preset.prompt_order ?? []) {
        if (!customPromptIds.has(entry.identifier) || seen.has(entry.identifier)) continue;
        seen.add(entry.identifier);
        entries.push({ identifier: entry.identifier, enabled: entry.enabled !== false });
    }
    for (const prompt of customPrompts) {
        if (seen.has(prompt.identifier)) continue;
        seen.add(prompt.identifier);
        entries.push({ identifier: prompt.identifier, enabled: prompt.enabled !== false });
    }
    return entries;
}

function preserveCustomAppPresetPrompts(fresh: PresetConfig, previous: PresetConfig | null | undefined): PresetConfig {
    const customPrompts = collectCustomAppPresetPrompts(previous);
    if (!previous || customPrompts.length === 0) return fresh;

    const customPromptIds = new Set(customPrompts.map(prompt => prompt.identifier));
    const customOrder = collectCustomAppPromptOrder(previous, customPromptIds, customPrompts);
    const basePrompts = (fresh.prompts ?? []).filter(prompt => (
        !customPromptIds.has(prompt.identifier) && !isCustomAppPromptIdentifier(prompt.identifier)
    ));
    const baseOrder = (fresh.prompt_order ?? []).filter(entry => (
        !customPromptIds.has(entry.identifier) && !isCustomAppPromptIdentifier(entry.identifier)
    ));
    const dividerIndex = baseOrder.findIndex(entry => entry.identifier === "shortTermMemory" || entry.identifier === "chatHistory");
    const promptOrder = dividerIndex >= 0
        ? [
            ...baseOrder.slice(0, dividerIndex + 1),
            ...customOrder,
            ...baseOrder.slice(dividerIndex + 1),
        ]
        : [...baseOrder, ...customOrder];

    return {
        ...fresh,
        prompts: [...basePrompts, ...customPrompts],
        prompt_order: promptOrder,
    };
}


// --- Presets ──────────────────────────────────────────


const REMOVED_BUILTIN_PROMPT_IDS = new Set([
    "diary_notewall_generation",
    "diary_notewall_reply",
    "vn_output_format",
    "vn_story_beats",
    "cocreate_write",
    "cocreate_discuss",
    "cocreate_tools_write",
    "cocreate_tools_read",
]);

function stripRemovedBuiltinFeaturePrompts(preset: PresetConfig): PresetConfig {
    if (!preset.builtIn) return preset;
    const prompts = (preset.prompts ?? []).filter(prompt => !REMOVED_BUILTIN_PROMPT_IDS.has(prompt.identifier));
    const promptOrder = (preset.prompt_order ?? []).filter(entry => !REMOVED_BUILTIN_PROMPT_IDS.has(entry.identifier));
    if (prompts.length === (preset.prompts ?? []).length && promptOrder.length === (preset.prompt_order ?? []).length) return preset;
    return { ...preset, prompts, prompt_order: promptOrder };
}

export function loadPresets(characterId?:string): PresetConfig[] {
    if (typeof window === "undefined") return [];
    try {
        const cachedPresets = readPresetsCache();
        const presets: PresetConfig[] = cachedPresets.map(stripDeprecatedPresetFields).map(stripRemovedBuiltinFeaturePrompts).map(repairBuiltinChatImmersion);
        let shouldPersistCleanup = JSON.stringify(cachedPresets) !== JSON.stringify(presets);

        // Ensure built-in preset exists and is up-to-date
        const existingBuiltin = presets.find(p => p.builtIn);
        if (!existingBuiltin) {
            const builtin = createBuiltinPreset();
            presets.unshift(builtin);
            savePresets(presets);
            shouldPersistCleanup = false;
        } else if ((existingBuiltin.builtInVersion ?? 0) < BUILTIN_PRESET_VERSION) {
            const fresh = preserveCustomAppPresetPrompts(createBuiltinPreset(), existingBuiltin);
            fresh.id = existingBuiltin.id;
            const idx = presets.indexOf(existingBuiltin);
            presets[idx] = fresh;
            savePresets(presets);
            shouldPersistCleanup = false;
        } else if (shouldPersistCleanup) {
            savePresets(presets);
        }

        return characterId ? presets.map(preset=>applyPresetModuleOverrides(preset,loadBindingConfig(),characterId)) : presets;
    } catch {
        return [];
    }
}

/** Reset the built-in preset to factory defaults. */
export function resetBuiltinPreset(): void {
    const presets = loadPresets();
    const idx = presets.findIndex(p => p.builtIn);
    const previous = idx >= 0 ? presets[idx] : null;
    const fresh = preserveCustomAppPresetPrompts(createBuiltinPreset(), previous);
    if (idx >= 0) {
        fresh.id = presets[idx].id; // preserve ID to avoid binding breakage
        presets[idx] = fresh;
    } else {
        presets.unshift(fresh);
    }
    savePresets(presets);
}

/** 把采样参数规整到 2 位小数，保留 undefined（泛型保持原字段的可选性）。 */
function round2<T extends number | undefined>(value: T): T {
    return (typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) / 100 : value) as T;
}

function stripDeprecatedPresetFields(preset: PresetConfig & { fold_tags?: unknown }): PresetConfig {
    const { fold_tags: _foldTags, ...rest } = preset;
    return {
        ...rest,
        // 采样浮点参数规整为 2 位小数：滑块 step="any" 会产生 1.7000000000000002 这类长浮点，
        // 这里在加载时一并清洗老数据（loadPresets 的 shouldPersistCleanup 会自动回写）。
        temperature: round2(rest.temperature),
        top_p: round2(rest.top_p),
        min_p: round2(rest.min_p),
        top_a: round2(rest.top_a),
        repetition_penalty: round2(rest.repetition_penalty),
        frequency_penalty: round2(rest.frequency_penalty),
        presence_penalty: round2(rest.presence_penalty),
        prompts: rest.prompts.map(({ injection_order: _injectionOrder, ...prompt }) => normalizePresetPromptScope(prompt)),
        // 老数据里可能只有 prompts 没有 prompt_order（早期新建/导入的预设）。
        // 这里按数组顺序补齐：界面和组装器从此读的是同一份顺序表。
        prompt_order: rest.prompt_order?.length
            ? rest.prompt_order
            : rest.prompts.map(p => ({ identifier: p.identifier, enabled: p.enabled })),
    };
}

function normalizePresetPromptScope(prompt: Prompt): Prompt {
    const legacyTags = prompt.tags && prompt.tags.length > 0
        ? prompt.tags
        : [
            ...(prompt.featureTag ? [prompt.featureTag] : []),
            ...(prompt.followUpOnly ? (prompt.featureTag ? ["followup"] : ["chat", "followup"]) : []),
        ];
    const normalizedTags = normalizePromptScopeTags(legacyTags);
    return {
        ...prompt,
        tags: normalizedTags,
        featureTag: undefined,
        followUpOnly: undefined,
    };
}

export function savePresets(presets: PresetConfig[]): void {
    if (typeof window === "undefined") return;
    writePresetsCache(presets.map(stripDeprecatedPresetFields));
    // 统一变更通知：预设管理器直接编辑保存此前不发事件，挂载中的聊天页（流式预览
    // 标签配置等）拿不到新配置，最终清洗按新预设、预览按旧预设。监听方刷新是幂等的。
    window.dispatchEvent(new CustomEvent("settings-presets-updated"));
}

export async function savePresetsAsync(presets: PresetConfig[]): Promise<void> {
    if (typeof window === "undefined") return;
    await writePresetsCacheAsync(presets.map(stripDeprecatedPresetFields));
    window.dispatchEvent(new CustomEvent("settings-presets-updated"));
}

export async function ensureSettingsStorageHydrated(): Promise<void> {
    await hydrateSettingsDb();
}

export function createPreset(name: string): PresetConfig {
    const now = getNow();
    return {
        id: generateId("preset"),
        name,
        description: "",
        createdAt: now,
        updatedAt: now,
        temperature: 1,
        top_p: 1,
        top_k: 0,
        frequency_penalty: 0,
        presence_penalty: 0,
        repetition_penalty: 1,
        openai_max_tokens: 0,
        openai_max_context: 100000,
        story_summary_tag: "summary",
        prompts: [],
        // 新建预设从第一天起就带上顺序表，避免出现「有条目但没有 order」的中间态
        prompt_order: [],
    };
}

export function parsePresetFromJson(text: string, fallbackName: string = "导入的预设"): PresetConfig | null {
    try {
        const obj = JSON.parse(text);
        if (!obj || typeof obj !== "object") return null;

        if (isUnsupportedPresetFormat(obj)) throw new Error(UNSUPPORTED_IMPORT_FORMAT);

        const preset = createPreset(obj.name || fallbackName);

        // Extract basic fields
        if (typeof obj.temperature === "number") preset.temperature = obj.temperature;
        if (typeof obj.top_p === "number") preset.top_p = obj.top_p;
        if (typeof obj.top_k === "number") preset.top_k = obj.top_k;
        if (typeof obj.frequency_penalty === "number") preset.frequency_penalty = obj.frequency_penalty;
        if (typeof obj.presence_penalty === "number") preset.presence_penalty = obj.presence_penalty;
        if (typeof obj.repetition_penalty === "number") preset.repetition_penalty = obj.repetition_penalty;
        if (typeof obj.openai_max_tokens === "number") preset.openai_max_tokens = obj.openai_max_tokens;
        if (typeof obj.openai_max_context === "number") preset.openai_max_context = obj.openai_max_context;
        if (Array.isArray(obj.enabled_generation_parameters)) {
            preset.enabled_generation_parameters = Array.from(
                new Set<GenerationParameterKey>(obj.enabled_generation_parameters.filter(isGenerationParameterKey)),
            );
        }
        // New preset globals
        if (typeof obj.top_a === "number") preset.top_a = obj.top_a;
        if (typeof obj.min_p === "number") preset.min_p = obj.min_p;
        if (typeof obj.wrap_in_quotes === "boolean") preset.wrap_in_quotes = obj.wrap_in_quotes;
        if (typeof obj.names_behavior === "number") preset.names_behavior = obj.names_behavior;
        if (typeof obj.send_if_empty === "string") preset.send_if_empty = obj.send_if_empty;
        if (typeof obj.impersonation_prompt === "string") preset.impersonation_prompt = obj.impersonation_prompt;
        if (typeof obj.new_chat_prompt === "string") preset.new_chat_prompt = obj.new_chat_prompt;
        if (typeof obj.new_group_chat_prompt === "string") preset.new_group_chat_prompt = obj.new_group_chat_prompt;
        if (typeof obj.new_example_chat_prompt === "string") preset.new_example_chat_prompt = obj.new_example_chat_prompt;
        if (typeof obj.continue_nudge_prompt === "string") preset.continue_nudge_prompt = obj.continue_nudge_prompt;
        if (typeof obj.group_nudge_prompt === "string") preset.group_nudge_prompt = obj.group_nudge_prompt;
        if (typeof obj.bias_preset_selected === "string") preset.bias_preset_selected = obj.bias_preset_selected;
        if (typeof obj.max_context_unlocked === "boolean") preset.max_context_unlocked = obj.max_context_unlocked;
        if (typeof obj.wi_format === "string") preset.wi_format = obj.wi_format;
        if (typeof obj.scenario_format === "string") preset.scenario_format = obj.scenario_format;
        if (typeof obj.personality_format === "string") preset.personality_format = obj.personality_format;
        if (typeof obj.story_summary_tag === "string") preset.story_summary_tag = obj.story_summary_tag;
        // 思维链标签解析与剔除文本（导出走整对象展开，导入这里必须逐项接住，否则配置静默丢失）
        if (typeof obj.thinking_tag === "string") preset.thinking_tag = obj.thinking_tag;
        if (typeof obj.online_thinking_tag === "string") preset.online_thinking_tag = obj.online_thinking_tag;
        if (typeof obj.online_thinking_enabled === "boolean") preset.online_thinking_enabled = obj.online_thinking_enabled;
        if (typeof obj.offline_thinking_enabled === "boolean") preset.offline_thinking_enabled = obj.offline_thinking_enabled;
        if (Array.isArray(obj.strip_texts)) {
            preset.strip_texts = obj.strip_texts.filter((item: unknown): item is string => typeof item === "string");
        }

        // 兼容酒馆 (SillyTavern) 预设格式解析：
        const rawPrompts = Array.isArray(obj.prompts) ? obj.prompts : [];
        const existingPromptsMap = new Map<string, Prompt>();

        if (rawPrompts.length > 0) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            rawPrompts.forEach((p: any) => {
                const identifier = p.identifier || p.name || `prompt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
                const normalized = normalizePresetPromptScope({
                    identifier,
                    name: String(p.name || p.identifier || "未命名"),
                    role: String(p.role || "system"),
                    content: String(p.content || ""),
                    injection_depth: Number(p.injection_depth) || 0,
                    enabled: p.enabled !== false,
                    system_prompt: Boolean(p.system_prompt || false),
                    marker: Boolean(p.marker || false),
                    forbid_overrides: Boolean(p.forbid_overrides || false),
                    injection_position: Number(p.injection_position) || 0,
                    featureTag: p.featureTag || undefined,
                    followUpOnly: p.followUpOnly === true ? true : undefined,
                    tags: Array.isArray(p.tags) && p.tags.length > 0 ? p.tags.map(String) : undefined,
                });
                existingPromptsMap.set(identifier, normalized);
            });
        }

        // 提取 prompt_order：优先读取 SillyTavern 原生 prompt_order 保证执行顺序，辅以白白工具箱分组
        let rawOrderList: Array<{ identifier: string; enabled?: unknown }> = [];

        // 1. 优先提取 SillyTavern 原生定义的 prompt_order（这是真正的执行顺序与头尾逻辑！）
        if (Array.isArray(obj.prompt_order)) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const orderWrapper = obj.prompt_order.find((item: any) => item && Array.isArray(item.order));
            if (orderWrapper && Array.isArray(orderWrapper.order)) {
                rawOrderList = orderWrapper.order;
            } else {
                rawOrderList = (obj.prompt_order as unknown[]).filter((entry: unknown): entry is { identifier: string; enabled?: unknown } =>
                    !!entry && typeof entry === "object" && typeof (entry as { identifier?: unknown }).identifier === "string"
                );
            }
        }

        // 2. 若原生 prompt_order 为空，再尝试白白工具箱的分组顺序作为兜底
        if (rawOrderList.length === 0) {
            const baibaiGroups = obj?.extensions?.baibaiToolkit?.presetPromptGroups?.groups;
            const baibaiPrompts = obj?.extensions?.baibaiToolkit?.presetPromptGroups?.prompts;
            if (Array.isArray(baibaiGroups) && baibaiPrompts && typeof baibaiPrompts === "object") {
                const sortedGroups = [...baibaiGroups]
                    .filter((g: any) => g && typeof g.id === "string")
                    .sort((a: any, b: any) => (Number(a.order) || 0) - (Number(b.order) || 0));

                const groupOrderMap = new Map<string, number>();
                sortedGroups.forEach((g: any, idx: number) => groupOrderMap.set(g.id, idx));

                const promptEntries = Object.entries(baibaiPrompts as Record<string, { groupId?: string }>);
                promptEntries.sort(([idA, dataA], [idB, dataB]) => {
                    const orderA = groupOrderMap.get(dataA?.groupId || "") ?? 9999;
                    const orderB = groupOrderMap.get(dataB?.groupId || "") ?? 9999;
                    return orderA - orderB;
                });
                rawOrderList = promptEntries.map(([identifier]) => ({ identifier, enabled: true }));
            }
        }

        // 标准酒馆内置 Marker 映射表（酒馆 prompt_order 中包含但 prompts 数组常不包含实体的项）
        const KNOWN_MARKER_MAP: Record<string, { name: string; marker: boolean; content?: string }> = {
            chatHistory: { name: "◇ [短期记忆]", marker: true },
            shortTermMemory: { name: "◇ [短期记忆]", marker: true },
            worldInfoBefore: { name: "◇ 世界书（角色前）", marker: true },
            worldInfoAfter: { name: "◇ 世界书（角色后）", marker: true },
            charDescription: { name: "◇ 角色描述", marker: true },
            charPersonality: { name: "◇ 角色性格", marker: true },
            personaDescription: { name: "◇ 用户人设", marker: true },
            characterRelations: { name: "◇ 角色关系", marker: true },
            calendarSchedule: { name: "◇ 日程", marker: true },
            memoryCore: { name: "◇ 核心记忆", marker: true },
            memoryLongTerm: { name: "◇ 长期记忆", marker: true },
            scenario: { name: "场景设定 (Scenario)", marker: false, content: "{{scenario}}" },
            dialogueExamples: { name: "对话示例 (Examples)", marker: false, content: "{{mesExamples}}" },
            authorNotes: { name: "作者注释 (Author's Note)", marker: false, content: "" },
        };

        // 按酒馆 prompt_order 的原始顺序构建 prompt_order 与 prompts，绝不打乱顺序
        const finalPrompts: Prompt[] = [];
        const finalOrder: PromptOrderEntry[] = [];
        const seenIdentifiers = new Set<string>();

        if (rawOrderList.length > 0) {
            for (const entry of rawOrderList) {
                const identifier = String(entry.identifier);
                if (!identifier || seenIdentifiers.has(identifier)) continue;
                seenIdentifiers.add(identifier);

                const isEnabled = entry.enabled !== false;
                finalOrder.push({ identifier, enabled: isEnabled });

                let prompt = existingPromptsMap.get(identifier);
                if (!prompt) {
                    // prompt_order 中存在但在 prompts 数组未定义的条目（酒馆常见情况，如 chatHistory、worldInfoBefore 等）
                    const known = KNOWN_MARKER_MAP[identifier];
                    if (known) {
                        prompt = {
                            identifier,
                            name: known.name,
                            role: "system",
                            content: known.content ?? "",
                            injection_depth: 0,
                            enabled: isEnabled,
                            marker: known.marker,
                        };
                    } else if (identifier === "main") {
                        prompt = {
                            identifier: "main",
                            name: "主提示词 (Main Prompt)",
                            role: "system",
                            content: typeof obj.main === "string" ? obj.main : (typeof obj.custom_prompt === "string" ? obj.custom_prompt : ""),
                            injection_depth: 0,
                            enabled: isEnabled,
                            system_prompt: true,
                        };
                    } else if (identifier === "jailbreak") {
                        prompt = {
                            identifier: "jailbreak",
                            name: "Jailbreak (越狱/后缀)",
                            role: "system",
                            content: typeof obj.jailbreak === "string" ? obj.jailbreak : "",
                            injection_depth: 0,
                            enabled: isEnabled,
                        };
                    } else {
                        prompt = {
                            identifier,
                            name: identifier,
                            role: "system",
                            content: "",
                            injection_depth: 0,
                            enabled: isEnabled,
                        };
                    }
                }
                finalPrompts.push(prompt);
            }
        }

        // 把 prompts 中存在但未包含在 prompt_order 中的其余条目追加在末尾
        for (const [id, prompt] of existingPromptsMap.entries()) {
            if (!seenIdentifiers.has(id)) {
                seenIdentifiers.add(id);
                finalPrompts.push(prompt);
                finalOrder.push({ identifier: id, enabled: prompt.enabled });
            }
        }

        preset.prompts = finalPrompts;
        preset.prompt_order = finalOrder;

        return preset;
    } catch (e) {
        if (e instanceof Error && e.message === UNSUPPORTED_IMPORT_FORMAT) throw e;
        return null;
    }
}

// --- WorldBooks ──────────────────────────────────────────

export function loadWorldBooks(): WorldBookConfig[] {
    if (typeof window === "undefined") return [];
    return [...readWorldBooksCache()];
}

export function saveWorldBooks(books: WorldBookConfig[]): void {
    if (typeof window === "undefined") return;
    writeWorldBooksCache(books);
}

export function createWorldBook(name: string): WorldBookConfig {
    const now = getNow();
    return {
        id: generateId("wb"),
        name,
        description: "",
        createdAt: now,
        updatedAt: now,
        entries: []
    };
}

function toKeyArray(v: unknown): string[] {
    if (v == null) return [];
    if (Array.isArray(v)) return v.map(String).map(s => s.trim()).filter(Boolean);
    if (typeof v === "string") return v.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    return [String(v).trim()];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseWorldBookEntry(e: any): WorldBookEntry {
    // 支持酒馆多种关键词字段命名（keys / key / keysecondary / secondary_keys / trigger 等）
    const primaryKeys = toKeyArray(e.key ?? e.keys ?? e.Keys ?? e.trigger ?? e.triggers);
    const secondaryKeys = toKeyArray(e.keysecondary ?? e.secondary_keys);
    const allKeys = [...new Set([...primaryKeys, ...secondaryKeys])].join(", ");

    const content = String(e.content ?? e.entry ?? e.text ?? e.value ?? "");
    const comment = String(e.comment ?? e.name ?? e.title ?? e.memo ?? "");
    const isDisabled = Boolean(e.disable || e.disabled || false) || (e.enabled === false) || (e.active === false);
    const isConstant = Boolean(e.constant || e.type === "constant" || false);
    const probability = typeof e.probability === "number" ? e.probability : 100;
    const depth = typeof e.depth === "number" ? e.depth : (e.position === 4 ? 4 : 0);
    const order = typeof e.order === "number" ? e.order : (typeof e.insertion_order === "number" ? e.insertion_order : (typeof e.priority === "number" ? e.priority : 50));

    return {
        uid: e.uid ? String(e.uid) : String(e.id || generateId("wb-entry")),
        key: allKeys,
        content,
        comment,
        use_regex: Boolean(e.use_regex || e.isRegex || false),
        disable: isDisabled,
        constant: isConstant,
        position: e.position !== undefined ? (typeof e.position === "string" && /^\d+$/.test(e.position) ? Number(e.position) : e.position) : "before_char",
        depth,
        probability,
        useProbability: Boolean(e.useProbability || probability < 100),
        role: Number(e.role) || 0,
        insertion_order: order,
    };
}

export function importCharacterBook(
    charId: string,
    charName: string,
    rawBook: { name?: string; description?: string; entries?: unknown[] }
): WorldBookConfig {
    const bookName = charName?.trim() || rawBook.name?.trim() || "导入的角色世界书";
    const newBook = createWorldBook(bookName);
    if (rawBook.description) newBook.description = rawBook.description;
    if (Array.isArray(rawBook.entries)) {
        newBook.entries = rawBook.entries.map((e, idx) => {
            const entry = parseWorldBookEntry(e);
            if (!entry.uid) entry.uid = `wb-entry-${Date.now()}-${idx}`;
            return entry;
        });
    }
    const currentBooks = loadWorldBooks();
    saveWorldBooks([newBook, ...currentBooks]);

    // 自动挂载世界书到角色的全局/专属绑定中
    try {
        const bindingConfig = loadBindingConfig();
        const charBinding = getCharacterBinding(bindingConfig, charId);
        const existingBookIds = charBinding.defaults.worldBookIds || [];
        if (!existingBookIds.includes(newBook.id)) {
            charBinding.defaults.worldBookIds = [...existingBookIds, newBook.id];
            const nextConfig = setCharacterBinding(bindingConfig, charBinding);
            saveBindingConfig(nextConfig);
        }
    } catch (e) {
        console.error("Failed to bind character worldbook", e);
    }
    return newBook;
}

export function parseWorldBookFromJson(text: string): WorldBookConfig | null {
    try {
        const obj = JSON.parse(text);
        if (!obj || typeof obj !== "object") return null;

        if (isUnsupportedWorldBookFormat(obj)) throw new Error(UNSUPPORTED_IMPORT_FORMAT);

        // 提取世界书名称与简介（兼容酒馆格式与嵌在 data/character_book 内的形态）
        const bookName = String(
            obj.name ||
            obj.title ||
            obj.data?.name ||
            obj.data?.character_book?.name ||
            obj.character_book?.name ||
            "导入的世界书"
        ).trim() || "导入的世界书";

        const bookDesc = String(
            obj.description ||
            obj.desc ||
            obj.data?.description ||
            obj.data?.character_book?.description ||
            obj.character_book?.description ||
            ""
        ).trim();

        // 提取各形态的酒馆/小手机条目
        let rawEntries: unknown[] = [];
        if (Array.isArray(obj)) {
            rawEntries = obj;
        } else if (Array.isArray(obj.entries)) {
            rawEntries = obj.entries;
        } else if (obj.entries && typeof obj.entries === "object") {
            rawEntries = Object.values(obj.entries);
        } else if (obj.data?.character_book?.entries) {
            const ent = obj.data.character_book.entries;
            rawEntries = Array.isArray(ent) ? ent : Object.values(ent);
        } else if (obj.character_book?.entries) {
            const ent = obj.character_book.entries;
            rawEntries = Array.isArray(ent) ? ent : Object.values(ent);
        } else if (obj.data?.entries) {
            const ent = obj.data.entries;
            rawEntries = Array.isArray(ent) ? ent : Object.values(ent);
        } else if (Array.isArray(obj.data)) {
            rawEntries = obj.data;
        } else if (obj.content || obj.key || obj.keys) {
            rawEntries = [obj];
        }

        if (rawEntries.length === 0) return null;

        const wb = createWorldBook(bookName);
        if (bookDesc) wb.description = bookDesc;
        wb.entries = rawEntries.map((e, idx) => {
            const parsed = parseWorldBookEntry(e);
            if (!parsed.uid) parsed.uid = `wb-entry-${Date.now()}-${idx}`;
            return parsed;
        });

        return wb;
    } catch (e) {
        if (e instanceof Error && e.message === UNSUPPORTED_IMPORT_FORMAT) throw e;
        return null;
    }
}

// --- Regexes ──────────────────────────────────────────

function normalizeRegexRuleTags(tags: unknown): string[] | undefined {
    const normalized = normalizeTags(tags);
    if (!normalized) return undefined;
    if (areTagsEqual(normalized, ["chat"])) return ["chat", "text"];
    if (areTagsEqual(normalized, ["group_chat"])) return ["group_chat", "text"];
    return normalized;
}

function normalizeRegexRuleScope(rule: RegexRule): RegexRule {
    const currentTags = normalizeTags(rule.tags);
    const nextTags = normalizeRegexRuleTags(rule.tags);

    if (!nextTags) {
        return rule.tags === undefined ? rule : { ...rule, tags: undefined };
    }

    if (currentTags && areTagsEqual(currentTags, nextTags)) return rule;
    return { ...rule, tags: nextTags };
}

function normalizeRegexGroupScopes(group: RegexConfig): RegexConfig {
    const currentRules = group.rules || [];
    const rules = currentRules.map(normalizeRegexRuleScope);
    return rules.every((rule, index) => rule === currentRules[index])
        ? group
        : { ...group, rules };
}

export function loadRegexes(): RegexConfig[] {
    if (typeof window === "undefined") return [];
    try {
        return readRegexesCache().map(normalizeRegexGroupScopes);
    } catch {
        return [];
    }
}

export function saveRegexes(regexes: RegexConfig[]): void {
    if (typeof window === "undefined") return;
    writeRegexesCache(regexes);
    window.dispatchEvent(new CustomEvent("settings-regexes-updated"));
}

export function createRegexGroup(name: string): RegexConfig {
    const now = getNow();
    return {
        id: generateId("regex"),
        name,
        description: "",
        createdAt: now,
        updatedAt: now,
        rules: []
    };
}

export function parseRegexFromJson(text: string, fallbackName: string = "导入的正则组"): RegexConfig | null {
    try {
        const obj = JSON.parse(text);
        if (!obj) return null;

        let rulesArray = [];
        if (Array.isArray(obj)) {
            // Raw array of rules is an unsupported import format.
            throw new Error(UNSUPPORTED_IMPORT_FORMAT);
        } else if (obj.rules && Array.isArray(obj.rules)) {
            // Group format: { name, rules: [...] } — our format
            rulesArray = obj.rules;
        } else if (obj.findRegex || obj.scriptName) {
            // Single regex script object without group wrapper is unsupported.
            throw new Error(UNSUPPORTED_IMPORT_FORMAT);
        } else {
            return null; // Don't know how to parse
        }

        // Determine group name: JSON name > filename > first rule's scriptName > default
        const groupName = obj.name || obj.scriptName || fallbackName
            || (rulesArray[0]?.scriptName ? String(rulesArray[0].scriptName) : "导入的正则组");

        const group = createRegexGroup(groupName);
        if (obj.description) group.description = String(obj.description);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        group.rules = rulesArray.map((r: any) => {
            // --- placement mapping ---
            // Some imports use promptOnly/markdownOnly flags alongside placement array.
            // If only promptOnly is set and placement is missing, default to [1] (input).
            let placement: number[] = Array.isArray(r.placement) ? r.placement.map(Number) : [1];
            if (r.promptOnly && !r.markdownOnly && placement.length === 0) {
                placement = [1];
            }

            // --- trimStrings ---
            let trimStrings: string[] | undefined;
            if (Array.isArray(r.trimStrings) && r.trimStrings.length > 0) {
                trimStrings = r.trimStrings.map(String);
            }

            return {
                id: r.id || generateId("regex-rule"),
                scriptName: String(r.scriptName || r.name || "未命名规则"),
                findRegex: String(r.findRegex || r.regex || ""),
                replaceString: String(r.replaceString || r.replace || ""),
                tags: normalizeRegexRuleTags(r.tags),
                disabled: Boolean(r.disabled || false),
                placement,
                trimStrings,
                markdownOnly: r.markdownOnly === true ? true : undefined,
                promptOnly: r.promptOnly === true ? true : undefined,
                runOnEdit: r.runOnEdit === true ? true : undefined,
                substituteRegex: typeof r.substituteRegex === "number" ? r.substituteRegex : undefined,
                minDepth: typeof r.minDepth === "number" && !isNaN(r.minDepth) ? r.minDepth : undefined,
                maxDepth: typeof r.maxDepth === "number" && !isNaN(r.maxDepth) ? r.maxDepth : undefined,
            };
        });

        return group;
    } catch (e) {
        if (e instanceof Error && e.message === UNSUPPORTED_IMPORT_FORMAT) throw e;
        return null;
    }
}

// --- API Configs ──────────────────────────────────────────

type LegacyApiConfig = ApiConfig & {
    toolProtocol?: "text" | "openai-compatible" | "anthropic" | "gemini";
};

function normalizeApiConfig(config: LegacyApiConfig): ApiConfig {
    const rest: Partial<LegacyApiConfig> = { ...config };
    delete rest.toolProtocol;
    return {
        ...(rest as ApiConfig),
        enableNativeTools: typeof config.enableNativeTools === "boolean"
            ? config.enableNativeTools
            : true,
        preventEmptyGenerateRambling: typeof config.preventEmptyGenerateRambling === "boolean"
            ? config.preventEmptyGenerateRambling
            : true,
    };
}

export function loadApiConfigs(): ApiConfig[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(API_CONFIGS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw) as LegacyApiConfig[];
        return Array.isArray(parsed) ? parsed.map(normalizeApiConfig) : [];
    } catch {
        return [];
    }
}

export function saveApiConfigs(configs: ApiConfig[]): void {
    if (typeof window === "undefined") return;
    kvSet(API_CONFIGS_KEY, JSON.stringify(configs.map(normalizeApiConfig)));
    window.dispatchEvent(new Event("settings-api-configs-updated"));
}

// --- Voice Configs ──────────────────────────────────────────

export function loadVoiceConfigs(): VoiceApiConfig[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(VOICE_CONFIGS_KEY);
        if (!raw) return [];
        return JSON.parse(raw) as VoiceApiConfig[];
    } catch {
        return [];
    }
}

export function saveVoiceConfigs(configs: VoiceApiConfig[]): void {
    if (typeof window === "undefined") return;
    kvSet(VOICE_CONFIGS_KEY, JSON.stringify(configs));
}

// --- Image Generation Settings ──────────────────────────────────────────

export const DEFAULT_NOVELAI_PRESET: import("./settings-types").NovelAiPreset = {
    id: "preset_default_anime",
    name: "默认动漫预设",
    model: NOVELAI_DEFAULT_MODEL,
    resolution: NOVELAI_DEFAULT_RESOLUTION,
    steps: NOVELAI_DEFAULT_STEPS,
    scale: NOVELAI_DEFAULT_SCALE,
    sampler: NOVELAI_DEFAULT_SAMPLER,
    noiseSchedule: NOVELAI_DEFAULT_NOISE_SCHEDULE,
    positivePrompt: "masterpiece, best quality, amazing quality, very aesthetic, absurdres",
    negativePrompt: "lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low quality, normal quality, jpeg artifacts, signature, watermark, username, blurry, artist name",
    qualityToggle: true,
    smea: false,
    smeaDyn: false,
};

export const DEFAULT_IMAGE_GENERATION_SETTINGS: ImageGenerationSettings = {
    enabled: true,
    provider: "openai",
    requestMode: "direct",
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-image-2",
    size: "1024x1024",
    quality: "auto",
    extraPrompt: "",
    novelai: {
        apiKey: "",
        requestMode: "direct",
        activePresetId: DEFAULT_NOVELAI_PRESET.id,
        presets: [DEFAULT_NOVELAI_PRESET],
    },
    characterReferences: {},
    userReferences: {},
    imageHosting: {
        provider: "none",
        imgbbApiKey: "",
        defaultExpirationSeconds: 0,
        maxUploadBytes: 900 * 1024,
        autoConvertToWebp: true,
        allowMascotUpload: false,
    },
};

function normalizeNovelAiPreset(preset: Partial<import("./settings-types").NovelAiPreset> | null | undefined, index: number): import("./settings-types").NovelAiPreset {
    return {
        id: typeof preset?.id === "string" && preset.id.trim() ? preset.id.trim() : `preset_nai_${Date.now()}_${index}`,
        name: typeof preset?.name === "string" && preset.name.trim() ? preset.name.trim() : `预设 ${index + 1}`,
        model: normalizeNovelAiModel(preset?.model),
        resolution: normalizeNovelAiResolution(preset?.resolution),
        steps: normalizeNovelAiSteps(preset?.steps),
        scale: normalizeNovelAiScale(preset?.scale),
        sampler: normalizeNovelAiSampler(preset?.sampler),
        noiseSchedule: normalizeNovelAiNoiseSchedule(preset?.noiseSchedule),
        positivePrompt: typeof preset?.positivePrompt === "string" ? preset.positivePrompt : DEFAULT_NOVELAI_PRESET.positivePrompt,
        negativePrompt: typeof preset?.negativePrompt === "string" ? preset.negativePrompt : DEFAULT_NOVELAI_PRESET.negativePrompt,
        qualityToggle: preset?.qualityToggle !== false,
        smea: preset?.smea === true,
        smeaDyn: preset?.smeaDyn === true,
    };
}

function normalizeOpenAiPreset(preset: Partial<OpenAiImagePreset> | null | undefined, index: number): OpenAiImagePreset {
    return {
        id: typeof preset?.id === "string" && preset.id.trim() ? preset.id.trim() : `preset_openai_${Date.now()}_${index}`,
        name: typeof preset?.name === "string" && preset.name.trim() ? preset.name.trim() : "默认方案",
        requestMode: preset?.requestMode === "server" || preset?.requestMode === "direct" ? preset.requestMode : DEFAULT_IMAGE_GENERATION_SETTINGS.requestMode,
        apiKey: typeof preset?.apiKey === "string" ? preset.apiKey : "",
        baseUrl: typeof preset?.baseUrl === "string" ? preset.baseUrl : DEFAULT_IMAGE_GENERATION_SETTINGS.baseUrl,
        model: typeof preset?.model === "string" ? preset.model : DEFAULT_IMAGE_GENERATION_SETTINGS.model,
        size: typeof preset?.size === "string" ? preset.size : DEFAULT_IMAGE_GENERATION_SETTINGS.size,
        quality: typeof preset?.quality === "string" ? preset.quality : DEFAULT_IMAGE_GENERATION_SETTINGS.quality,
        extraPrompt: typeof preset?.extraPrompt === "string" ? preset.extraPrompt : "",
    };
}

function normalizeImageGenerationSettings(settings: Partial<ImageGenerationSettings> | null | undefined): ImageGenerationSettings {
    const rawRefs = settings?.characterReferences && typeof settings.characterReferences === "object"
        ? settings.characterReferences
        : {};
    const refs: ImageGenerationSettings["characterReferences"] = {};
    for (const [characterId, rawRef] of Object.entries(rawRefs)) {
        if (!rawRef || typeof rawRef !== "object") continue;
        const crop = rawRef.faceCrop;
        const size = crop && typeof crop.size === "number" ? Math.max(0.18, Math.min(1, crop.size)) : 0.46;
        refs[characterId] = {
            assetId: typeof rawRef.assetId === "string" && rawRef.assetId ? rawRef.assetId : undefined,
            updatedAt: typeof rawRef.updatedAt === "number" ? rawRef.updatedAt : Date.now(),
            featurePrompt: typeof rawRef.featurePrompt === "string" ? rawRef.featurePrompt : "",
            enabled: rawRef.enabled !== false,
            selfieOnly: rawRef.selfieOnly !== false,
            faceCrop: crop && typeof crop.x === "number" && typeof crop.y === "number"
                ? {
                    x: Math.max(0, Math.min(1, crop.x)),
                    y: Math.max(0, Math.min(1, crop.y)),
                    size,
                }
                : { x: 0.27, y: 0.12, size: 0.46 },
        };
    }
    const rawUserRefs = settings?.userReferences && typeof settings.userReferences === "object" ? settings.userReferences : {};
    const userRefs: ImageGenerationSettings["characterReferences"] = {};
    for (const [identityId, rawRef] of Object.entries(rawUserRefs)) {
        if (!rawRef || typeof rawRef !== "object") continue;
        const crop = rawRef.faceCrop;
        userRefs[identityId] = {
            assetId: typeof rawRef.assetId === "string" && rawRef.assetId ? rawRef.assetId : undefined,
            updatedAt: typeof rawRef.updatedAt === "number" ? rawRef.updatedAt : Date.now(),
            featurePrompt: typeof rawRef.featurePrompt === "string" ? rawRef.featurePrompt : "",
            enabled: rawRef.enabled !== false,
            faceCrop: crop && typeof crop.x === "number" && typeof crop.y === "number"
                ? { x: Math.max(0, Math.min(1, crop.x)), y: Math.max(0, Math.min(1, crop.y)),
                    size: Math.max(0.18, Math.min(1, typeof crop.size === "number" ? crop.size : 0.46)) }
                : { x: 0.27, y: 0.12, size: 0.46 },
        };
    }
    const provider = settings?.provider === "novelai" ? "novelai" : "openai";
    const requestMode = settings?.requestMode === "server" || settings?.requestMode === "direct"
        ? settings.requestMode
        : DEFAULT_IMAGE_GENERATION_SETTINGS.requestMode;
    const hosting: Partial<ImageGenerationSettings["imageHosting"]> = settings?.imageHosting && typeof settings.imageHosting === "object"
        ? settings.imageHosting
        : {};
    const hostingProvider = hosting.provider === "imgbb" ? "imgbb" : "none";
    const defaultExpirationSeconds = typeof hosting.defaultExpirationSeconds === "number"
        ? Math.max(0, Math.min(15552000, Math.floor(hosting.defaultExpirationSeconds)))
        : DEFAULT_IMAGE_GENERATION_SETTINGS.imageHosting.defaultExpirationSeconds;
    const maxUploadBytes = typeof hosting.maxUploadBytes === "number"
        ? Math.max(64 * 1024, Math.min(32 * 1024 * 1024, Math.floor(hosting.maxUploadBytes)))
        : DEFAULT_IMAGE_GENERATION_SETTINGS.imageHosting.maxUploadBytes;

    const rawOpenAiPresets = settings?.openaiPresets;
    const openaiPresets = Array.isArray(rawOpenAiPresets) && rawOpenAiPresets.length > 0
        ? rawOpenAiPresets.map((preset, index) => normalizeOpenAiPreset(preset, index))
        : [normalizeOpenAiPreset({
            id: "preset_openai_default",
            name: "默认方案",
            requestMode,
            apiKey: settings?.apiKey,
            baseUrl: settings?.baseUrl,
            model: settings?.model,
            size: settings?.size,
            quality: settings?.quality,
            extraPrompt: settings?.extraPrompt,
        }, 0)];
    const activeOpenAiPresetId = typeof settings?.activeOpenAiPresetId === "string"
        && openaiPresets.some(preset => preset.id === settings.activeOpenAiPresetId)
        ? settings.activeOpenAiPresetId
        : openaiPresets[0].id;
    const activeOpenAiPreset = openaiPresets.find(preset => preset.id === activeOpenAiPresetId) || openaiPresets[0];

    const rawNai = settings?.novelai;
    let naiPresets = Array.isArray(rawNai?.presets) && rawNai.presets.length > 0
        ? rawNai.presets.map((p, idx) => normalizeNovelAiPreset(p, idx))
        : [DEFAULT_NOVELAI_PRESET];
    let activePresetId = typeof rawNai?.activePresetId === "string" ? rawNai.activePresetId : naiPresets[0].id;
    if (!naiPresets.some(p => p.id === activePresetId)) {
        activePresetId = naiPresets[0].id;
    }

    const novelai: import("./settings-types").NovelAiSettings = {
        apiKey: typeof rawNai?.apiKey === "string" ? rawNai.apiKey : "",
        requestMode: rawNai?.requestMode === "server" || rawNai?.requestMode === "direct"
            ? rawNai.requestMode
            : requestMode,
        activePresetId,
        presets: naiPresets,
    };

    return {
        ...DEFAULT_IMAGE_GENERATION_SETTINGS,
        ...(settings || {}),
        provider,
        requestMode: activeOpenAiPreset.requestMode,
        apiKey: activeOpenAiPreset.apiKey,
        baseUrl: activeOpenAiPreset.baseUrl,
        model: activeOpenAiPreset.model,
        size: activeOpenAiPreset.size,
        quality: activeOpenAiPreset.quality,
        extraPrompt: activeOpenAiPreset.extraPrompt,
        openaiPresets,
        activeOpenAiPresetId,
        novelai,
        characterReferences: refs,
        userReferences: userRefs,
        imageHosting: {
            ...DEFAULT_IMAGE_GENERATION_SETTINGS.imageHosting,
            ...hosting,
            provider: hostingProvider,
            defaultExpirationSeconds,
            maxUploadBytes,
            autoConvertToWebp: hosting.autoConvertToWebp !== false,
            allowMascotUpload: hosting.allowMascotUpload === true,
            imgbbApiKey: typeof hosting.imgbbApiKey === "string" ? hosting.imgbbApiKey : "",
        },
    };
}

export function loadImageGenerationSettings(): ImageGenerationSettings {
    if (typeof window === "undefined") return { ...DEFAULT_IMAGE_GENERATION_SETTINGS };
    try {
        const raw = kvGet(IMAGE_GENERATION_SETTINGS_KEY);
        if (!raw) return { ...DEFAULT_IMAGE_GENERATION_SETTINGS };
        return normalizeImageGenerationSettings(JSON.parse(raw) as Partial<ImageGenerationSettings>);
    } catch {
        return { ...DEFAULT_IMAGE_GENERATION_SETTINGS };
    }
}

export function saveImageGenerationSettings(settings: ImageGenerationSettings): void {
    if (typeof window === "undefined") return;
    kvSet(IMAGE_GENERATION_SETTINGS_KEY, JSON.stringify(normalizeImageGenerationSettings(settings)));
    window.dispatchEvent(new CustomEvent("settings-image-generation-updated"));
}

// --- Binding Config ──────────────────────────────────────────

const DEFAULT_BINDING_CONFIG: BindingConfig = {
    globalDefaults: {},
    appDefaults: {},
    characterBindings: []
};

function normalizeBindingConfig(config: BindingConfig): { config: BindingConfig; changed: boolean } {
    let changed = false;
    const appDefaults = { ...(config.appDefaults ?? {}) } as Record<string, BindingSlot | undefined>;
    for (const deadAppId of ["forum", "cocreate", "vn"]) {
        if (deadAppId in appDefaults) { delete appDefaults[deadAppId]; changed = true; }
    }
    const characterBindings = config.characterBindings.map(binding => {
        const appOverrides = { ...binding.appOverrides } as Record<string, BindingSlot | undefined>;
        if (appOverrides.weibo) {
            if (!appOverrides.game) appOverrides.game = appOverrides.weibo;
            delete appOverrides.weibo;
            changed = true;
        }
        if (appOverrides.fortune) {
            if (!appOverrides.interview_magazine) appOverrides.interview_magazine = appOverrides.fortune;
            delete appOverrides.fortune;
            changed = true;
        }
        if (appOverrides.forum || appOverrides.cocreate || appOverrides.vn) {
            delete appOverrides.forum;
            delete appOverrides.cocreate;
            delete appOverrides.vn;
            changed = true;
        }
        return { ...binding, appOverrides: appOverrides as CharacterBinding["appOverrides"] };
    });
    return {
        config: {
            ...config,
            appDefaults: appDefaults as BindingConfig["appDefaults"],
            characterBindings,
        },
        changed,
    };
}

export function loadBindingConfig(): BindingConfig {
    if (typeof window === "undefined") return { ...DEFAULT_BINDING_CONFIG };
    try {
        const raw = kvGet(BINDINGS_KEY);
        if (!raw) {
            // Attempt migration from legacy overrides
            const migrated = migrateLegacyOverrides();
            if (migrated) {
                saveBindingConfig(migrated, false);
                return migrated;
            }
            return { ...DEFAULT_BINDING_CONFIG };
        }
        const normalized = normalizeBindingConfig(JSON.parse(raw) as BindingConfig);
        if (normalized.changed) saveBindingConfig(normalized.config, false);
        return normalized.config;
    } catch {
        return { ...DEFAULT_BINDING_CONFIG };
    }
}

/** Freeze old per-character degrees before identity bindings can be changed. */
function freezeLegacyUserKnowledge(config: BindingConfig): void {
    const identities = loadUserIdentities();
    if(!identities.length) return;
    const characters = loadCharacters();
    let changed = false;
    const next = characters.map(character=>{
        const legacyDegree = !character.userKnowledgeLevels && isUserKnowledgeLevel(character.userRelationship);
        const legacyRelation = !!character.userRelationship?.trim() && !isUserKnowledgeLevel(character.userRelationship) && !character.legacyUserRelationshipIdentityId;
        if(!legacyDegree && !legacyRelation) return character;
        const slot = resolveBinding(config,character.id,"chat");
        const identity = identities.find(i=>i.id===slot.userIdentityId) || identities[0];
        changed = true;
        return {...character,
            ...(legacyDegree ? {userKnowledgeLevels:{[identity.id]:character.userRelationship as "stranger" | "known" | "familiar" | "close"}} : {}),
            ...(legacyRelation ? {legacyUserRelationshipIdentityId:identity.id} : {})};
    });
    if(changed) saveCharacters(next);
}

export function saveBindingConfig(config: BindingConfig, notify: boolean = true): void {
    if (typeof window === "undefined") return;
    // Read old config directly: loadBindingConfig can call this during legacy migration.
    const previousRaw = kvGet(BINDINGS_KEY);
    if(previousRaw) {
        try {
            const previous = JSON.parse(previousRaw) as BindingConfig;
            if(previous.globalDefaults && Array.isArray(previous.characterBindings)) freezeLegacyUserKnowledge({...previous,appDefaults:previous.appDefaults || {}});
        } catch { /* Invalid old bindings must not block saving a valid new config. */ }
    }
    kvSet(BINDINGS_KEY, JSON.stringify(config));
    if (notify) window.dispatchEvent(new CustomEvent("settings-bindings-updated"));
}

/**
 * 全局默认绑定「所见即所得」：文本、生图、预设、用户身份不再有"未设置"态。
 * 未设置（或指向已删除对象）时，把实际兜底值写进存储——API=第一个配置、
 * 预设=内置预设、身份=列表第一条——让绑定界面显示的就是实际生效的，
 * 消灭"没绑却悄悄用了第一个"的静默兜底（多身份用户曾因此身份错乱进记忆）。
 * 列表为空的项保持缺省。应用启动和绑定界面加载时各跑一次即可，不在热路径调用。
 */
export function ensureGlobalBindingDefaults(): void {
    if (typeof window === "undefined") return;
    const config = loadBindingConfig();
    const global = config.globalDefaults;
    let changed = false;

    const apiConfigs = loadApiConfigs();
    if (apiConfigs.length > 0 && !apiConfigs.some(c => c.id === global.apiConfigId)) {
        global.apiConfigId = apiConfigs[0].id;
        changed = true;
    }
    const imageSettings = loadImageGenerationSettings();
    const imageBindingOptions = getImageGenerationBindingOptions(imageSettings);
    if (imageBindingOptions.length > 0 && !imageBindingOptions.some(option => option.id === global.imageConfigId)) {
        global.imageConfigId = getActiveImageGenerationBindingId(imageSettings);
        changed = true;
    }
    const presets = loadPresets();
    if (presets.length > 0 && !presets.some(p => p.id === global.presetId)) {
        global.presetId = (presets.find(p => p.builtIn) ?? presets[0]).id;
        changed = true;
    }
    const identities = loadUserIdentities();
    if (identities.length > 0 && !identities.some(i => i.id === global.userIdentityId)) {
        global.userIdentityId = identities[0].id;
        changed = true;
    }

    if (changed) saveBindingConfig(config);
}

/**
 * 删除 API 配置后清理绑定里的悬空引用。
 * 不清理的话，指向已删除配置的绑定会让配置解析抛错（剧情模式曾因此整页白屏）。
 */
export function removeApiConfigReferences(apiConfigId: string): void {
    const config = loadBindingConfig();
    let changed = false;
    const cleanSlot = (slot: BindingSlot): BindingSlot => {
        const next = { ...slot };
        if (next.apiConfigId === apiConfigId) { delete next.apiConfigId; changed = true; }
        if (next.translationApiConfigId === apiConfigId) { delete next.translationApiConfigId; changed = true; }
        return next;
    };
    const cleanSlotMap = <T extends Partial<Record<string, BindingSlot>>>(slots: T): T => {
        const next: Partial<Record<string, BindingSlot>> = {};
        for (const [key, slot] of Object.entries(slots)) {
            next[key] = slot ? cleanSlot(slot) : slot;
        }
        return next as T;
    };
    const next: BindingConfig = {
        ...config,
        globalDefaults: cleanSlot(config.globalDefaults),
        characterBindings: config.characterBindings.map(binding => ({
            ...binding,
            defaults: cleanSlot(binding.defaults),
            appOverrides: cleanSlotMap(binding.appOverrides),
        })),
    };
    if (config.appDefaults) next.appDefaults = cleanSlotMap(config.appDefaults);
    const auxFields = [
        "memorySummaryApiConfigId",
        "embeddingApiConfigId",
        "photoVisionApiConfigId",
        "mascotApiConfigId",
        "qaApiConfigId",
        "reasoningTranslateApiConfigId",
    ] as const;
    for (const field of auxFields) {
        if (next[field] === apiConfigId) {
            delete next[field];
            changed = true;
        }
    }
    if (changed) saveBindingConfig(next);
}

export function getCharacterBinding(config: BindingConfig, characterId: string): CharacterBinding {
    const existing = config.characterBindings.find(b => b.characterId === characterId);
    if (existing) return existing;
    return { characterId, defaults: {}, appOverrides: {} };
}

export function setCharacterBinding(config: BindingConfig, binding: CharacterBinding): BindingConfig {
    const index = config.characterBindings.findIndex(b => b.characterId === binding.characterId);
    const newBindings = [...config.characterBindings];
    if (index >= 0) {
        newBindings[index] = binding;
    } else {
        newBindings.push(binding);
    }
    return { ...config, characterBindings: newBindings };
}

/**
 * Cascade resolution: global defaults → APP defaults → character defaults → character APP overrides.
 * Effective priority: character binding > APP binding > global binding.
 * undefined/empty fields mean "inherit from parent level".
 */
export function resolveBinding(
    config: BindingConfig,
    characterId?: string,
    appId?: string
): BindingSlot {
    const global = config.globalDefaults;

    // Start with global defaults
    const resolved: BindingSlot = {
        apiConfigId: global.apiConfigId,
        translationApiConfigId: global.translationApiConfigId,
        imageConfigId: global.imageConfigId,
        voiceConfigId: global.voiceConfigId,
        presetId: global.presetId,
        userIdentityId: global.userIdentityId,
        worldBookIds: global.worldBookIds ? [...global.worldBookIds] : undefined,
        topicWorldBookIds: global.topicWorldBookIds ? [...global.topicWorldBookIds] : undefined,
        regexIds: global.regexIds ? [...global.regexIds] : undefined,
    };

    const applySlot = (slot: BindingSlot, includeVoice = true): void => {
        if (slot.apiConfigId) resolved.apiConfigId = slot.apiConfigId;
        if (slot.translationApiConfigId) resolved.translationApiConfigId = slot.translationApiConfigId;
        if (slot.imageConfigId) resolved.imageConfigId = slot.imageConfigId;
        if (includeVoice && slot.voiceConfigId) resolved.voiceConfigId = slot.voiceConfigId;
        if (slot.presetId) resolved.presetId = slot.presetId;
        if (slot.userIdentityId) resolved.userIdentityId = slot.userIdentityId;
        if (slot.worldBookIds && slot.worldBookIds.length > 0) resolved.worldBookIds = [...slot.worldBookIds];
        if (slot.topicWorldBookIds) resolved.topicWorldBookIds = [...slot.topicWorldBookIds];
        if (slot.regexIds && slot.regexIds.length > 0) resolved.regexIds = [...slot.regexIds];
    };

    const charBinding = characterId ? config.characterBindings.find(b => b.characterId === characterId) : undefined;
    // The two Browser bindings are scoped to their own app. A world book/API chosen
    // in "all APPs → Browser/反查手机浏览器" must override generic character defaults;
    // the character's explicit override for this same Browser is still strongest.
    const isolatedBrowser = appId === "browser" || appId === "checkphone_browser";
    if (isolatedBrowser && charBinding) applySlot(charBinding.defaults);
    if (appId && config.appDefaults?.[appId]) applySlot(config.appDefaults[appId]!, false);
    if (!isolatedBrowser && charBinding) applySlot(charBinding.defaults);

    // Whole-phone books apply only to non-browser phone generation.
    if (appId === "checkphone" && config.appDefaults?.checkphone?.worldBookIds?.length) {
        resolved.worldBookIds = [...config.appDefaults.checkphone.worldBookIds];
    }

    // 角色的专属 APP 覆盖是最精确的一层，优先级最高。
    if (appId && charBinding?.appOverrides[appId]) {
        applySlot(charBinding.appOverrides[appId]!, false);
    }

    return resolved;
}

/**
 * Resolve auxiliary API config for system features.
 * Falls back to global default apiConfigId if not explicitly set.
 */
export function resolveAuxiliaryApiConfig(
    field: "memorySummaryApiConfigId" | "embeddingApiConfigId" | "mascotApiConfigId" | "reasoningTranslateApiConfigId" | "qaApiConfigId"
): ApiConfig | null {
    const config = loadBindingConfig();
    const apiConfigs = loadApiConfigs();
    const auxId = config[field];
    if (auxId) {
        const found = apiConfigs.find(c => c.id === auxId);
        if (found) return found;
    }
    // Fallback: global default API config
    if (config.globalDefaults.apiConfigId) {
        return apiConfigs.find(c => c.id === config.globalDefaults.apiConfigId) ?? null;
    }
    return null;
}

// --- Migration from legacy CharacterSettingsOverride ---

type LegacyOverride = {
    characterId: string;
    presetId?: string;
    worldBookId?: string;
    regexId?: string;
};

// --- Follow-up Config ──────────────────────────────────────────

export type FollowUpConfig = {
    enabled?: boolean;
    maxConsecutive?: number;
    prompt: string;              // 追发提示词，支持 {{count}} {{delay}} 占位符
    anxietyThreshold: number;    // 触发阈值（默认 50，0-100）
    anxietyFieldName: string;    // 状态值字段名（默认 "焦虑值"）
    anxietyMinDelay: number;     // 最短延迟 秒（焦虑=100 时，默认 15）
    anxietyMaxDelay: number;     // 最长延迟 秒（焦虑=阈值时，默认 180）
};

export type ChatSendConfig = {
    multiSendGapMs: number;      // 连续多发消息间隙（毫秒）
};

const DEFAULT_FOLLOW_UP_PROMPT = `你已经在未收到{{user}}回复的情况下主动发送了{{count}}条消息。距你上次发消息已过{{delay}}秒。请根据{{char}}的性格决定是静默还是继续发消息。
如果继续发消息，内容应该自然，遵循chat_output_format的格式，不要重复之前说过的话。
如果没有自然内容就保持沉默，不输出聊天消息；状态栏按用户的开关设置。`;


export function getDefaultFollowUpConfig(): FollowUpConfig {
    return {
        prompt: DEFAULT_FOLLOW_UP_PROMPT,
        enabled: true,
        maxConsecutive: 3,
        anxietyThreshold: 50,
        anxietyFieldName: "焦虑值",
        anxietyMinDelay: 15,
        anxietyMaxDelay: 180,
    };
}

export function getDefaultChatSendConfig(): ChatSendConfig {
    return {
        multiSendGapMs: 1500,
    };
}

export function loadFollowUpConfig(): FollowUpConfig {
    if (typeof window === "undefined") return getDefaultFollowUpConfig();
    try {
        const raw = kvGet(FOLLOW_UP_CONFIG_KEY);
        if (!raw) return getDefaultFollowUpConfig();
        const parsed = JSON.parse(raw) as Partial<FollowUpConfig>;
        const defaults = getDefaultFollowUpConfig();
        return {
            enabled: parsed.enabled !== false,
            maxConsecutive: Math.max(1,Math.min(10,parsed.maxConsecutive??3)),
            prompt: typeof parsed.prompt === "string" && parsed.prompt.trim() ? (parsed.prompt.includes("如果决定静默，只输出状态值和内心想法") ? defaults.prompt : parsed.prompt) : defaults.prompt,
            anxietyThreshold: typeof parsed.anxietyThreshold === "number" ? Math.max(0, Math.min(100, parsed.anxietyThreshold)) : defaults.anxietyThreshold,
            anxietyFieldName: typeof parsed.anxietyFieldName === "string" && parsed.anxietyFieldName.trim() ? parsed.anxietyFieldName : defaults.anxietyFieldName,
            anxietyMinDelay: typeof parsed.anxietyMinDelay === "number" ? Math.max(5, Math.min(300, parsed.anxietyMinDelay)) : defaults.anxietyMinDelay,
            anxietyMaxDelay: typeof parsed.anxietyMaxDelay === "number" ? Math.max(15, Math.min(600, parsed.anxietyMaxDelay)) : defaults.anxietyMaxDelay,
        };
    } catch {
        return getDefaultFollowUpConfig();
    }
}

export function saveFollowUpConfig(config: FollowUpConfig): void {
    if (typeof window === "undefined") return;
    kvSet(FOLLOW_UP_CONFIG_KEY, JSON.stringify(config));
}

export function loadChatSendConfig(): ChatSendConfig {
    if (typeof window === "undefined") return getDefaultChatSendConfig();
    try {
        const raw = kvGet(CHAT_SEND_CONFIG_KEY);
        if (!raw) return getDefaultChatSendConfig();
        const parsed = JSON.parse(raw) as Partial<ChatSendConfig>;
        const defaults = getDefaultChatSendConfig();
        return {
            multiSendGapMs: typeof parsed.multiSendGapMs === "number"
                ? Math.max(500, Math.min(10000, Math.round(parsed.multiSendGapMs / 500) * 500))
                : defaults.multiSendGapMs,
        };
    } catch {
        return getDefaultChatSendConfig();
    }
}

export function saveChatSendConfig(config: ChatSendConfig): void {
    if (typeof window === "undefined") return;
    const normalized = {
        multiSendGapMs: Math.max(500, Math.min(10000, Math.round(config.multiSendGapMs / 500) * 500)),
    };
    kvSet(CHAT_SEND_CONFIG_KEY, JSON.stringify(normalized));
}

// --- User Identities ──────────────────────────────────────────

export function loadUserIdentities(): UserIdentity[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(USER_IDENTITIES_KEY);
        if (!raw) return [];
        return JSON.parse(raw) as UserIdentity[];
    } catch {
        return [];
    }
}

export function saveUserIdentities(identities: UserIdentity[]): void {
    if (typeof window === "undefined") return;
    kvSet(USER_IDENTITIES_KEY, JSON.stringify(identities));
    window.dispatchEvent(new CustomEvent(USER_IDENTITIES_UPDATED_EVENT));
}

export const USER_IDENTITIES_UPDATED_EVENT = "user-identities-updated";

/**
 * Resolve user identity through the binding cascade:
 *   global defaults → APP defaults → character defaults → character APP overrides.
 * Falls back to first identity if binding has no userIdentityId set.
 */
export function resolveUserIdentity(characterId?: string, appId?: string): UserIdentity | null {
    const identities = loadUserIdentities();
    if (identities.length === 0) return null;
    const config = loadBindingConfig();
    const resolved = resolveBinding(config, characterId, appId);
    const identity = identities.find(i => i.id === resolved.userIdentityId) || identities[0];
    freezeLegacyUserKnowledge(config);
    const character = characterId ? loadCharacters().find(c => c.id === characterId) : null;
    return character ? scopeUserIdentity(identity, userKnowledgeLevel(character, identity.id)) : identity;
}

// --- Migration from legacy CharacterSettingsOverride ---

function migrateLegacyOverrides(): BindingConfig | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = kvGet(LEGACY_OVERRIDES_KEY);
        if (!raw) return null;

        const legacyOverrides = JSON.parse(raw) as LegacyOverride[];
        if (!Array.isArray(legacyOverrides) || legacyOverrides.length === 0) return null;

        const config: BindingConfig = {
            globalDefaults: {},
            appDefaults: {},
            characterBindings: legacyOverrides.map(o => ({
                characterId: o.characterId,
                defaults: {
                    presetId: o.presetId,
                    worldBookIds: o.worldBookId ? [o.worldBookId] : undefined,
                    regexIds: o.regexId ? [o.regexId] : undefined,
                },
                appOverrides: {}
            }))
        };

        return config;
    } catch {
        return null;
    }
}
