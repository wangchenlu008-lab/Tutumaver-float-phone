"use client";
import {memoryContentLimit,splitMemoryText,joinMemorySegments,compareMemoryChronology,detectMemoryMergeGroups,planMemoryMerge} from "@/lib/memory-entry-parts";
import {memoryRunSignal,memoryRunState,pauseMemoryRun,resumeMemoryRun} from "@/lib/memory-runtime";
import { ChatMemorySelector } from './chat-memory-selector';
import { batchSyncLiveMemory } from "@/lib/live-memory-sync";
import { loadWeverseState } from "@/lib/weverse-storage";
import { ytbMemorySources } from "@/lib/ytb-memory";


import { Component, useState, useEffect, useCallback, useMemo, type CSSProperties, type ReactNode } from "react";
import { Trash2, Zap, Clock, Users, Archive, AlertCircle, Search, Brain, FileText, MoreHorizontal, Plus, Edit3, X, Check, ChevronRight, Filter, type LucideIcon } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/modal";
import { getMemoryEventSourceTag, MEMORY_SOURCE_TAG_ORDER, MemoryTimeline } from "./memory-timeline";
import { Toggle } from "@/components/ui/form";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import type { MemoryEntry, MemoryConfig } from "@/lib/memory-types";
import { DEFAULT_CORE_MEMORY_PROMPT, DEFAULT_SUMMARIZATION_PROMPT } from "@/lib/memory-types";
import {
    loadMemoryConfig,
    saveMemoryConfig,
    loadMemoryEntriesByType,
    saveMemoryEntry,
    mergeLongTermMemoryGroups,
    incrementCoreMemoryCounter,
    deleteMemoryEntry,
    deleteCharacterMemoriesByType,
    getAllCharacterIdsWithMemories,
    getMemoryCountByType,
    getEventCounter,
    getCoreMemoryCounter,
    getLastSummarizedTimestamp,
    getLastCoreSummarizedTimestamp,
} from "@/lib/memory-storage";
import { hydrateChatStorage } from "@/lib/chat-storage";
import { filterTimelineByAllowedSources, loadNativeTimeline, type NativeTimelineEntry } from "@/lib/short-term-assembler";
import { isSharedMemoryEvent, timelineEntryKey, memorySelectionKey } from "@/lib/memory-classification";
import { memoryDateLabel, validMemoryDate, type SummarySegment } from "@/lib/memory-event-meta";
import { loadYtbState, saveYtbState } from "@/lib/ytb-storage";
import { summarizeYtbSources } from "@/lib/ytb-summary";
import { runSummarizationPipeline } from "@/lib/memory-summarizer";
import { runCoreMemoryPipeline } from "@/lib/core-memory-builder";
import { resolveAuxiliaryApiConfig, resolveUserIdentity } from "@/lib/settings-storage";
import { generateEmbedding, resolveEmbeddingModel } from "@/lib/memory-embedding";
import { BINDING_ACCENTS } from "@/lib/ui-accent-colors";

type MemoryView = "list" | "detail" | "settings";
type MemoryTab = "short" | "shared" | "core" | "long";
type MemoryBudgetKey = "shortTermTokenBudget" | "coreMemoryTokenBudget" | "longTermTokenBudget";

const MEMORY_TOKEN_BUDGET_MAX = 100000;
const MEMORY_TOKEN_BUDGET_MIN: Record<MemoryBudgetKey, number> = {
    shortTermTokenBudget: 1000,
    coreMemoryTokenBudget: 100,
    longTermTokenBudget: 200,
};
const MEMORY_TOKEN_BUDGET_STEP: Record<MemoryBudgetKey, number> = {
    shortTermTokenBudget: 5000,
    coreMemoryTokenBudget: 1000,
    longTermTokenBudget: 1000,
};

// 详情页时间线最多解析渲染的条数：全量历史可能有几万条，
// 一次性解析+渲染会把 iOS Safari 的单页内存顶爆（灰屏杀页）
const MEMORY_TIMELINE_ENTRY_CAP = 2000;

/** 详情页兜底：时间线渲染抛错时显示提示，而不是整页白屏 */
class MemoryDetailBoundary extends Component<{ children?: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        if (this.state.failed) {
            return <p className="text-center ts-14 mt-10 text-secondary">这一页加载出错了，返回上一页再试一次。</p>;
        }
        return this.props.children;
    }
}

type SummarizeRange = "auto" | "all" | number;

const SUMMARIZE_RANGE_OPTIONS: Array<{ value: SummarizeRange; label: string; desc?: string }> = [
    { value: "auto", label: "接着上次总结", desc: "默认方式，从上次进度继续" },
    { value: 1, label: "最近 1 天" },
    { value: 3, label: "最近 3 天" },
    { value: 7, label: "最近 7 天" },
    { value: 14, label: "最近 14 天" },
    { value: 30, label: "最近 30 天" },
    { value: "all", label: "全部历史" },
];

type MemorySourceKey = keyof NonNullable<MemoryConfig["shortTermAllowedSources"]>;

/** 记忆来源开关：同时作用于短期上下文与长期总结 */
const MEMORY_SOURCE_OPTIONS: Array<{ key: MemorySourceKey; label: string }> = [
    { key: "chat", label: "私聊上下文" },
    { key: "group_chat", label: "群聊上下文" },
    { key: "moments", label: "朋友圈" },
    { key: "worldline", label: "世界线" },
    { key: "phone", label: "电话" },
    { key: "sms", label: "短信" },
    { key: "twitter", label: "X" },
    { key: "lysn", label: "LYSN 泡泡" },
    { key: "checkphone", label: "查手机" },
    { key: "diary", label: "手记便签" },
    { key: "xiaohongshu", label: "小红书" },
    { key: "weverse", label: "Weverse" },
    { key: "netflix", label: "Netflix 观影回传" },
    { key: "ytb", label: "Youtube（可随录播删除）" },
    { key: "interview_magazine", label: "在场访谈" },
    { key: "game", label: "内置小游戏" },
    { key: "story", label: "剧情" },
    { key: "custom_app", label: "自定义应用" },
];

type MemoryEditorState = {
    sourceApp?: MemoryEntry["sourceApp"];
    sourceMessageIds?: string[];
    type: MemoryEntry["type"];
    entry?: MemoryEntry;
    content: string;
    occurredFrom?: string;
    occurredTo?: string;
    metadata?: MemoryEntry["metadata"];
    segments?: SummarySegment[];
};

const memorySettingsIconStyle = (color: string): CSSProperties => ({
    "--icon-color": color,
} as CSSProperties);

function MemorySettingsIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
    return (
        <span className="card-icon" style={memorySettingsIconStyle(color)}>
            <Icon size={22} strokeWidth={1.75} />
        </span>
    );
}

function MemorySettingsSliderItem({
    icon,
    color,
    label,
    desc,
    value,
    min,
    max,
    step,
    onChange,
}: {
    icon: LucideIcon;
    color: string;
    label: string;
    desc: string;
    value: number;
    min: number;
    max: number;
    step: number;
    onChange: (value: number) => void;
}) {
    return (
        <div className="menu-item memory-slider-item">
            <div className="memory-slider-header">
                <MemorySettingsIcon icon={icon} color={color} />
                <div className="menu-label-group">
                    <span className="menu-label">{label}</span>
                    <span className="menu-desc">{desc}</span>
                </div>
                <span className="ui-slider-value memory-slider-current">{value}</span>
            </div>
            <input
                type="range"
                min={min}
                max={max}
                step={step}
                value={value}
                onChange={e => onChange(Number(e.target.value))}
                className="ui-slider memory-settings-slider"
                aria-label={label}
            />
        </div>
    );
}

function relativeTime(isoStr: string): string {
    const diff = Date.now() - new Date(isoStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins}分钟前`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}小时前`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}天前`;
    const weeks = Math.floor(days / 7);
    if (weeks < 4) return `${weeks}周前`;
    return `${Math.floor(days / 30)}个月前`;
}

type CharacterMemoryInfo = {
    character: Character;
    longTermCount: number;
    coreCount: number;
    shortTermCount: number;
};

type Props = {
    view: MemoryView;
    selectedCharId?: string;
    onSelectChar: (charId: string) => void;
    onNotice?: (msg: string) => void;
    filterOpen?: boolean;
    onFilterOpenChange?: (open: boolean) => void;
    onFilterStateChange?: (state: { visible: boolean; activeCount: number; mergeVisible?: boolean }) => void;
    mergeOpen?: boolean;
    onMergeOpenChange?: (open: boolean) => void;
};

export function MemoryBankPage({
    view,
    selectedCharId,
    onSelectChar,
    onNotice,
    filterOpen = false,
    onFilterOpenChange,
    onFilterStateChange,
    mergeOpen = false,
    onMergeOpenChange,
}: Props) {
    const [config, setConfig] = useState<MemoryConfig>(loadMemoryConfig);
    const [characters, setCharacters] = useState<CharacterMemoryInfo[]>([]);
    const [activeTab, setActiveTab] = useState<MemoryTab>("short");
    const [coreEntries, setCoreEntries] = useState<MemoryEntry[]>([]);
    const [longTermEntries, setLongTermEntries] = useState<MemoryEntry[]>([]);
    const [shortTermEvents, setShortTermEvents] = useState<NativeTimelineEntry[]>([]);
    const [sharedEvents, setSharedEvents] = useState<NativeTimelineEntry[]>([]);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [,refreshRunState]=useState(0);
    useEffect(()=>{const refresh=()=>refreshRunState(n=>n+1);window.addEventListener("memory-run-updated",refresh);return()=>window.removeEventListener("memory-run-updated",refresh);},[]);
    useEffect(() => {
        if (view !== "detail" || !selectedCharId) return;
        const readProgress = () => {
            const run = memoryRunState(selectedCharId);
            return [getEventCounter(selectedCharId), getCoreMemoryCounter(selectedCharId), Boolean(memoryRunSignal(selectedCharId)), (run.retryAfter ?? 0) > Date.now()].join(":");
        };
        let previous = readProgress();
        const timer = window.setInterval(() => {
            const next = readProgress();
            if (next === previous) return;
            previous = next;
            refreshRunState(n => n + 1);
        }, 1000);
        return () => window.clearInterval(timer);
    }, [view, selectedCharId]);
    const [loading, setLoading] = useState(false);
    const [selecting, setSelecting] = useState(false);
    const [chatSelectionOpen, setChatSelectionOpen] = useState(false);
    const [pickedEntries, setPickedEntries] = useState<Set<string>>(new Set());
    const [summarizing, setSummarizing] = useState(false);
    const [rebuildingCore, setRebuildingCore] = useState(false);
    const [editingPrompt, setEditingPrompt] = useState<string | null>(null);
    const [editingCorePrompt, setEditingCorePrompt] = useState<string | null>(null);
    const [confirmDeleteEntryId, setConfirmDeleteEntryId] = useState<string | null>(null);
    const [confirmClearAll, setConfirmClearAll] = useState(false);
    const [pickedCharId, setPickedCharId] = useState<string | null>(null);
    const [entryMenuId, setEntryMenuId] = useState<string | null>(null);
    const [memoryEditor, setMemoryEditor] = useState<MemoryEditorState | null>(null);
    const [savingMemory, setSavingMemory] = useState(false);
    const [mergeMode,setMergeMode]=useState<"manual"|"auto"|null>(null);
    const [mergePicked,setMergePicked]=useState<Set<string>>(new Set());
    const [mergeReverse,setMergeReverse]=useState(true);
    const [mergeSaving,setMergeSaving]=useState(false);
    const [mergeConfirm,setMergeConfirm]=useState(false);
    const mergeEligible=useMemo(()=>longTermEntries.filter(e=>!e.metadata?.sourceRevoked),[longTermEntries]);
    const detectedMergeGroups=useMemo(()=>mergeOpen&&mergeMode==="auto"?detectMemoryMergeGroups(mergeEligible):[],[mergeOpen,mergeMode,mergeEligible]);
    const mergeGroups=useMemo(()=>mergeMode==="auto"?detectedMergeGroups.filter(g=>g.every(e=>mergePicked.has(e.id))):[mergeEligible.filter(e=>mergePicked.has(e.id))].filter(g=>g.length>1),[mergeMode,detectedMergeGroups,mergeEligible,mergePicked]);
    const mergePreview=useMemo(()=>{try{return mergeGroups.flatMap(g=>planMemoryMerge(g));}catch{return [];}},[mergeGroups]);
    const mergeBefore=mergeGroups.reduce((n,g)=>n+g.length,0);
    const mergeChars=mergeGroups.reduce((n,g)=>n+g.reduce((m,e)=>m+e.content.length,0),0);
    useEffect(()=>{if(!mergeOpen){setMergeMode(null);setMergePicked(new Set());setMergeConfirm(false);setMergeReverse(true);}},[mergeOpen]);
    useEffect(()=>{if(view!=="detail"||activeTab!=="long"){onMergeOpenChange?.(false);}},[view,activeTab,selectedCharId,onMergeOpenChange]);
    const [summarizeRangeOpen, setSummarizeRangeOpen] = useState(false);
    const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
    const [activeTimelineTags, setActiveTimelineTags] = useState<Set<string>>(new Set());

    const disabledSourceCount = MEMORY_SOURCE_OPTIONS
        .filter(source => (config.shortTermAllowedSources ?? {})[source.key] === false).length;

    // Resolve selected character object from ID
    const selectedChar = selectedCharId
        ? loadCharacters().find(c => c.id === selectedCharId) ?? null
        : null;

    const filterEvents = activeTab === "shared" ? sharedEvents : shortTermEvents;
    const timelineTagCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const event of filterEvents) {
            const tag = getMemoryEventSourceTag(event);
            counts.set(tag, (counts.get(tag) || 0) + 1);
        }
        return Array.from(counts.entries()).sort((a, b) =>
            MEMORY_SOURCE_TAG_ORDER.indexOf(a[0]) - MEMORY_SOURCE_TAG_ORDER.indexOf(b[0]));
    }, [filterEvents]);

    const timelineFilterVisible = view === "detail" && (activeTab === "short" || activeTab === "shared");

    useEffect(() => {
        onFilterStateChange?.({ visible: timelineFilterVisible, activeCount: activeTimelineTags.size, mergeVisible: view==="detail"&&activeTab==="long" });
    }, [activeTimelineTags.size, onFilterStateChange, timelineFilterVisible,view,activeTab]);

    useEffect(() => {
        setActiveTimelineTags(new Set());
        onFilterOpenChange?.(false);
    }, [activeTab, onFilterOpenChange, selectedCharId]);

    const loadCharacterList = useCallback(async (isCancelled?: () => boolean) => {
        const allChars = loadCharacters();

        let charIdsWithMem: string[] = [];
        try { charIdsWithMem = await getAllCharacterIdsWithMemories(); } catch { /* DB may fail */ }

        const infos: CharacterMemoryInfo[] = [];
        const seen = new Set<string>();

        // Characters with memories first
        for (const id of charIdsWithMem) {
            const char = allChars.find(c => c.id === id);
            if (!char) continue;
            seen.add(id);
            let ltCount = 0;
            let coreCount = 0;
            try {
                [ltCount, coreCount] = await Promise.all([
                    getMemoryCountByType(id, "long_term"),
                    getMemoryCountByType(id, "core"),
                ]);
            } catch { /* ignore */ }
            infos.push({ character: char, longTermCount: ltCount, coreCount, shortTermCount: 0 });
        }

        // Remaining characters
        for (const char of allChars) {
            if (seen.has(char.id)) continue;
            infos.push({ character: char, longTermCount: 0, coreCount: 0, shortTermCount: 0 });
        }

        if (isCancelled?.()) return;
        setCharacters(infos);

        // 短期计数逐个异步补齐：loadNativeTimeline 是全量组装，重数据账号
        // 在循环里同步跑完会长时间卡死主线程、瞬时吃掉大量内存
        for (const info of infos) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (isCancelled?.()) return;
            let stCount = 0;
            try { stCount = filterTimelineByAllowedSources(loadNativeTimeline(info.character.id)).length; } catch { /* ignore */ }
            if (isCancelled?.()) return;
            setCharacters(prev => prev.map(item =>
                item.character.id === info.character.id ? { ...item, shortTermCount: stCount } : item));
        }
    }, []);

    useEffect(() => {
        let cancelled = false;
        void loadCharacterList(() => cancelled);
        return () => { cancelled = true; };
    }, [loadCharacterList]);

    // Load detail data when entering detail view
    const loadDetailData = useCallback(async (charId: string) => {
        setLoading(true);
        try {
            await hydrateChatStorage();
            const [core, lt] = await Promise.all([
                loadMemoryEntriesByType(charId, "core"),
                loadMemoryEntriesByType(charId, "long_term"),
            ]);
            setCoreEntries(core);
            setLongTermEntries(lt);
        } catch {
            setCoreEntries([]);
            setLongTermEntries([]);
        }
        // Native timeline is sync (localStorage) — no await needed.
        // 只取最近一段（全量可能几万条），防止解析+渲染把 iOS Safari 内存顶爆
        const timeline = filterTimelineByAllowedSources(loadNativeTimeline(charId)).slice(-MEMORY_TIMELINE_ENTRY_CAP);
        setShortTermEvents(timeline.filter(e => !isSharedMemoryEvent(e)));
        setSharedEvents(timeline.filter(isSharedMemoryEvent));
        setLoading(false);
    }, []);

    // Reload detail data when view changes to detail
    useEffect(() => {
        if (view === "detail" && selectedCharId) {
            setActiveTab("short");
            setSelecting(false); setPickedEntries(new Set());
            setExpandedId(null);
            loadDetailData(selectedCharId);
        }
    }, [view, selectedCharId, loadDetailData]);

    useEffect(() => {
        if(view !== "detail" || !selectedCharId)return;
        const refresh=()=>{void loadDetailData(selectedCharId);};
        const names = ["memory-run-updated", "worldline-updated", "memory-sources-updated", "ytb-updated", "weverse-updated", "netflix-updated"];
        names.forEach(name => window.addEventListener(name, refresh));
        return () => names.forEach(name => window.removeEventListener(name, refresh));
    },[view,selectedCharId,loadDetailData]);

    // Reset editing prompt when leaving settings
    useEffect(() => {
        if (view !== "settings") {
            setEditingPrompt(null);
            setEditingCorePrompt(null);
        }
    }, [view]);

    const handleSelectChar = (char: Character) => {
        onSelectChar(char.id);
    };

    const handleDeleteEntry = async (id: string) => {
        await deleteMemoryEntry(id);
        setCoreEntries(prev => prev.filter(e => e.id !== id));
        setLongTermEntries(prev => prev.filter(e => e.id !== id));
        setEntryMenuId(null);
        loadCharacterList();
    };

    const handleClearEntries = async (type: "core" | "long_term") => {
        if (!selectedCharId) return;
        await deleteCharacterMemoriesByType(selectedCharId, type);
        if (type === "core") setCoreEntries([]);
        else setLongTermEntries([]);
        loadCharacterList();
    };

    const showNotice = (msg: string) => {
        onNotice?.(msg);
    };

    const handleManualSummarize = async (range: SummarizeRange = "auto") => {
        if (!selectedCharId || summarizing) return;
        resumeMemoryRun(selectedCharId);
        setSummarizeRangeOpen(false);
        setSummarizing(true);
        try {
            const sinceTimestamp = typeof range === "number"
                ? new Date(Date.now() - range * 86400000).toISOString()
                : undefined;
            const afterTimestamp = range === "all"
                ? undefined
                : sinceTimestamp ?? getLastSummarizedTimestamp(selectedCharId) ?? undefined;
            const timelineCount = loadNativeTimeline(
                selectedCharId,
                afterTimestamp ? { afterTimestamp, summaryWatermark: range === "auto" } : undefined,
            ).length;
            if (timelineCount < 1) {
                showNotice("所选范围没有可总结的事件");
                return;
            }

            const result = await runSummarizationPipeline(
                selectedCharId,
                selectedChar?.name ?? "",
                range === "all" ? { force: true } : sinceTimestamp ? { sinceTimestamp } : undefined,
            );
            if (result.success) {
                showNotice("本轮总结已保存；剩余内容请查看进度或再次手动继续，不会后台连续追完。");
                loadDetailData(selectedCharId);
                loadCharacterList();
            } else {
                showNotice(result.error || "总结失败");
            }
        } catch (err) {
            console.error("[MemoryBank] Manual summarize failed:", err);
            showNotice("总结失败: " + String(err));
        } finally {
            setSummarizing(false);
        }
    };

    const handleManualRebuildCore = async () => {
        if (!selectedCharId || rebuildingCore) return;
        resumeMemoryRun(selectedCharId);
        setRebuildingCore(true);
        try {

            const result = await runCoreMemoryPipeline(selectedCharId, selectedChar?.name ?? "");
            if (result.success) {
                showNotice(result.rebuiltCount ? `核心记忆已重建（${result.rebuiltCount}条）` : "核心记忆已重建");
                loadDetailData(selectedCharId);
                loadCharacterList();
            } else {
                showNotice(result.error || "核心记忆重建失败");
            }
        } catch (err) {
            console.error("[MemoryBank] Manual core rebuild failed:", err);
            showNotice("核心记忆重建失败: " + String(err));
        } finally {
            setRebuildingCore(false);
        }
    };

    const saveBudget = (key: MemoryBudgetKey, value: number) => {
        if (!Number.isFinite(value)) return;
        const min = MEMORY_TOKEN_BUDGET_MIN[key];
        const nextValue = Math.min(MEMORY_TOKEN_BUDGET_MAX, Math.max(min, Math.round(value)));
        const next = { ...config, [key]: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    const saveInterval = (value: number) => {
        if (!Number.isFinite(value)) return;
        const nextValue = Math.min(200, Math.max(10, Math.round(value)));
        const next = { ...config, summarizationEventInterval: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    const saveRawRetention = (key: 'automaticRawRetention' | 'manualRawRetention', value: number) => {
        if (!Number.isFinite(value)) return;
        const next = {...config, [key]: Math.max(0, Math.min(key === 'automaticRawRetention' ? 400 : 200, Math.round(value)))};
        setConfig(next); saveMemoryConfig(next);
    };

    const saveCoreInterval = (value: number) => {
        if (!Number.isFinite(value)) return;
        const nextValue = Math.min(20, Math.max(1, Math.round(value)));
        const next = { ...config, coreSummarizationInterval: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    // ── Prompt editing ──
    const handleSavePrompt = () => {
        if (editingPrompt === null) return;
        const next = { ...config, summarizationPrompt: editingPrompt };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("提示词已保存");
    };

    const handleResetPrompt = () => {
        setEditingPrompt(DEFAULT_SUMMARIZATION_PROMPT);
        const next = { ...config, summarizationPrompt: DEFAULT_SUMMARIZATION_PROMPT };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("已恢复默认提示词");
    };

    const handleSaveCorePrompt = () => {
        if (editingCorePrompt === null) return;
        const next = { ...config, coreMemoryPrompt: editingCorePrompt };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("核心记忆提示词已保存");
    };

    const handleResetCorePrompt = () => {
        setEditingCorePrompt(DEFAULT_CORE_MEMORY_PROMPT);
        const next = { ...config, coreMemoryPrompt: DEFAULT_CORE_MEMORY_PROMPT };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("核心记忆提示词已恢复默认");
    };

    const createManualMemoryId = (type: MemoryEntry["type"]) => (
        `mem_${type === "core" ? "core" : "lt"}_manual_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    );

    const isManualMemoryEntry = (entry: MemoryEntry) => {
        const origin = String(entry.metadata?.origin ?? "");
        return origin === "user_manual" || origin === "user_edited" || entry.id.includes("_manual_");
    };

    const maybeBuildManualMemoryEmbedding = async (type: MemoryEntry["type"], content: string): Promise<number[] | undefined> => {
        if (type !== "long_term" || !config.vectorRecallEnabled) return undefined;
        const embeddingApiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
        if (!embeddingApiConfig || !resolveEmbeddingModel(embeddingApiConfig)) return undefined;
        try {
            return await generateEmbedding(content, embeddingApiConfig) ?? undefined;
        } catch {
            return undefined;
        }
    };

    const openCreateMemoryEditor = (type: MemoryEntry["type"]) => {
        setEntryMenuId(null);
        setMemoryEditor({ type, content: "", occurredFrom: "", occurredTo: "" });
    };

    const openEditMemoryEditor = (entry: MemoryEntry) => {
        setEntryMenuId(null);
        setMemoryEditor({ type: entry.type, entry, content: entry.content, occurredFrom: String(entry.metadata?.occurredFrom || ""), occurredTo: String(entry.metadata?.occurredTo || ""), metadata: entry.metadata, segments: entry.metadata?.summarySegments as SummarySegment[] | undefined });
    };

    const handleSaveManualMemory = async () => {
        if (!selectedCharId || !memoryEditor || savingMemory) return;
        const content = memoryEditor.segments?.length ? joinMemorySegments(memoryEditor.segments) : memoryEditor.content.trim();
        if (!content.trim()) {
            showNotice("记忆内容不能为空");
            return;
        }
        const start = memoryEditor.occurredFrom?.trim() || "";
        const end = memoryEditor.occurredTo?.trim() || "";
        if (!validMemoryDate(start) || !validMemoryDate(end) || (end && !start) || (start && end && end < start)) {
            showNotice("请填写有效时间：YYYY-MM 或 YYYY-MM-DD，结束不得早于开始"); return;
        }

        setSavingMemory(true);
        try {
            const now = new Date().toISOString();
            const type = memoryEditor.type;
            const source = memoryEditor.entry;
            const contentChanged = !source || source.content !== content || String(source.metadata?.occurredFrom || "") !== start || String(source.metadata?.occurredTo || "") !== end;
            const embedding = type === "long_term" && content.length <= memoryContentLimit(type) && !memoryEditor.metadata?.manualSelection
                ? (contentChanged ? await maybeBuildManualMemoryEmbedding(type, `${start}${end ? ` — ${end}` : ""} ${content}`) : source?.embedding)
                : undefined;
            const entry: MemoryEntry = source
                ? {
                    ...source,
                    content,
                    embedding,
                    updatedAt: now,
                    metadata: {
                        ...(source.metadata ?? {}),
                        ...(memoryEditor.metadata ?? {}),
                        occurredFrom: start, occurredTo: end,
                        embeddingModel: resolveAuxiliaryApiConfig("embeddingApiConfigId") ? resolveEmbeddingModel(resolveAuxiliaryApiConfig("embeddingApiConfigId")!) : undefined,
                        summarySegments: memoryEditor.segments,
                        origin: isManualMemoryEntry(source) ? "user_manual" : "user_edited",
                        editedByUser: true,
                    },
                }
                : {
                    id: createManualMemoryId(type),
                    characterId: selectedCharId,
                    sourceApp: memoryEditor.sourceApp || "chat",
                    sourceMessageIds: memoryEditor.sourceMessageIds,
                    type,
                    content,
                    embedding,
                    importance: type === "core" ? 0.95 : 0.8,
                    createdAt: now,
                    updatedAt: now,
                    metadata: {
                        ...(memoryEditor.metadata ?? {}),
                        origin: "user_manual", occurredFrom: start, occurredTo: end,
                        embeddingModel: resolveAuxiliaryApiConfig("embeddingApiConfigId") ? resolveEmbeddingModel(resolveAuxiliaryApiConfig("embeddingApiConfigId")!) : undefined,
                        summarySegments: memoryEditor.segments,
                    },
                };

            const savedParts=await saveMemoryEntry(entry);
            // A confirmed manual long-term entry counts once, without starting an API request here.
            if (!source && type === 'long_term' && entry.metadata?.manualSelection) incrementCoreMemoryCounter(selectedCharId);
            await loadDetailData(selectedCharId);
            setMemoryEditor(null);
            setExpandedId(savedParts[0]?.id||entry.id);
            loadCharacterList();
            showNotice((type === "core" ? "核心记忆" : "长期记忆")+`已保存${savedParts.length>1?`，按上限拆为 ${savedParts.length} 条`:""}`);
        } catch (error) {
            console.error("[MemoryBank] Save manual memory failed:", error);
            showNotice("记忆保存失败: " + String(error));
        } finally {
            setSavingMemory(false);
        }
    };

    const executeMemoryMerge=async()=>{
        if(!selectedCharId||mergeSaving||!mergePreview.length||!mergeBefore)return;
        setMergeSaving(true);
        try{
            const saved=await mergeLongTermMemoryGroups(selectedCharId,mergeGroups,mergeMode==="auto");
            setMergeConfirm(false);
            onMergeOpenChange?.(false);
            setExpandedId(null);
            await loadDetailData(selectedCharId);
            void loadCharacterList();
            showNotice(`已合并：${mergeBefore} 条 → ${saved.length} 条`);
        }catch(error){setMergeConfirm(false);showNotice("合并失败："+String(error instanceof Error?error.message:error));}
        finally{setMergeSaving(false);}
    };
    const chooseMergeMode=(mode:"manual"|"auto")=>{
        setMergeMode(mode);setMergeConfirm(false);
        setMergePicked(new Set(mode==="auto"?detectMemoryMergeGroups(mergeEligible).flatMap(g=>g.map(e=>e.id)):[]));
    };
    const toggleMergeIds=(ids:string[])=>setMergePicked(prev=>{
        const next=new Set(prev),remove=ids.every(id=>next.has(id));
        for(const id of ids)if(remove)next.delete(id);else next.add(id);
        return next;
    });
    const renderMergeSheet=()=>{
        if(!mergeOpen||activeTab!=="long")return null;
        const close=()=>{if(!mergeSaving)onMergeOpenChange?.(false);};
        const ordered=[...mergeEligible].sort(compareMemoryChronology);
        if(mergeReverse)ordered.reverse();
        const allIds=mergeMode==="auto"?detectedMergeGroups.flatMap(g=>g.map(e=>e.id)):ordered.map(e=>e.id);
        const check=(checked:boolean)=><span aria-hidden="true" style={{flexShrink:0,display:"grid",placeItems:"center",width:20,height:20,borderRadius:"50%",border:"1px solid currentColor",background:checked?"var(--c-accent)":"transparent"}}>{checked&&<Check size={14}/>}</span>;
        return <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={close}>
            <div className="modal-sheet mem-edit-sheet" data-ui="modal-sheet" onClick={event=>event.stopPropagation()}>
                <div className="modal-header" data-ui="modal-header">
                    <button className="modal-header-btn modal-header-btn-muted" disabled={mergeSaving} onClick={()=>{if(mergeConfirm)setMergeConfirm(false);else if(mergeMode){setMergeMode(null);setMergePicked(new Set());}else close();}} aria-label={mergeMode?"返回":"关闭"}>{mergeMode?<ChevronRight size={18} style={{transform:"rotate(180deg)"}}/>:<X size={18}/>}</button>
                    <h3 className="modal-title">{mergeConfirm?"确认合并":mergeMode==="auto"?"自动检测":mergeMode==="manual"?"手动选择":"合并记忆"}</h3>
                    <button className="modal-header-btn modal-header-btn-muted" disabled={mergeSaving} onClick={close} aria-label="关闭"><X size={18}/></button>
                </div>
                <div className="modal-body mem-edit-body" data-ui="modal-body">
                    {!mergeMode?<div className="flex flex-col gap-3">
                        <button className="g-card text-left" style={{padding:12,width:"100%"}} onClick={()=>chooseMergeMode("auto")}><span className="ts-14">自动检测</span><p className="ts-12 text-secondary" style={{marginTop:4,lineHeight:1.6}}>识别同一原始记忆的完整拆分批次，保留原始顺序并重新组合。</p></button>
                        <button className="g-card text-left" style={{padding:12,width:"100%"}} onClick={()=>chooseMergeMode("manual")}><span className="ts-14">手动选择</span><p className="ts-12 text-secondary" style={{marginTop:4,lineHeight:1.6}}>自由选择长期记忆，按发生时间从早到晚合并。</p></button>
                        <p className="ts-12 text-secondary">仅整理现有正文，不重新总结，不调用 API。单条最多 3000 字符。</p>
                    </div>:mergeConfirm?<div className="flex flex-col gap-3">
                        <p className="ts-14">将 {mergeBefore} 条长期记忆合并为 {mergePreview.length} 条。原文及事件来源保留；不调用 API。</p>
                        {mergePreview.map((e,i)=><div className="g-card" key={e.id} style={{padding:12}}><div className="ts-12 text-secondary">第 {i+1} 条 · {memoryDateLabel(e)||"时间未指定"} · {e.content.length} 字符</div><div className="ts-12" style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",marginTop:6,lineHeight:1.65}}>{e.content}</div></div>)}
                        <button className="ui-btn ui-btn-primary mem-edit-save-btn" disabled={mergeSaving||!mergePreview.length} onClick={executeMemoryMerge}>{mergeSaving?"合并中…":"确认合并"}</button>
                    </div>:<div className="flex flex-col gap-2">
                        <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
                            <button className="ui-btn" disabled={!allIds.length} onClick={()=>setMergePicked(new Set(allIds))}>全选</button>
                            <button className="ui-btn" disabled={!allIds.length} onClick={()=>setMergePicked(new Set(allIds.filter(id=>!mergePicked.has(id))))}>反选</button>
                            {mergeMode==="manual"&&<button className="ui-btn" onClick={()=>setMergeReverse(v=>!v)}>{mergeReverse?"从新到旧":"从旧到新"}</button>}
                        </div>
                        {mergeMode==="auto"?detectedMergeGroups.length?detectedMergeGroups.map(g=>{
                            const ids=g.map(e=>e.id),checked=ids.every(id=>mergePicked.has(id)),preview=planMemoryMerge(g),date=memoryDateLabel(preview[0]);
                            return <button key={g[0].id} className="g-card text-left" role="checkbox" aria-checked={checked} onClick={()=>toggleMergeIds(ids)} style={{display:"flex",alignItems:"flex-start",gap:10,padding:12,width:"100%",minWidth:0}}>{check(checked)}<span className="ts-12" style={{flex:1,minWidth:0,whiteSpace:"pre-wrap",overflowWrap:"anywhere",lineHeight:1.65}}>{date||"时间未指定"} · {g.length} 条 → {preview.length} 条<br/>{preview[0].content.slice(0,100)}</span></button>;
                        }):<p className="ts-12 text-secondary">未发现可以安全自动合并的完整拆分批次。可使用手动选择。</p>:ordered.length?ordered.map(e=><button key={e.id} className="g-card text-left" role="checkbox" aria-checked={mergePicked.has(e.id)} onClick={()=>toggleMergeIds([e.id])} style={{display:"flex",alignItems:"flex-start",gap:10,padding:12,width:"100%",minWidth:0}}>{check(mergePicked.has(e.id))}<span className="ts-12" style={{flex:1,minWidth:0,whiteSpace:"pre-wrap",overflowWrap:"anywhere",lineHeight:1.65}}>{memoryDateLabel(e)||`入库 ${relativeTime(e.createdAt)}`} · {e.content.length} 字符<br/>{e.content.length>140?e.content.slice(0,140)+"…":e.content}</span></button>):<p className="ts-12 text-secondary">没有可选的长期记忆。</p>}
                        {mergeEligible.length!==longTermEntries.length&&<p className="ts-12 text-secondary">部分记录的关联来源已删除，需先检查原记录，不参与合并。</p>}
                        <div className="mem-edit-footer"><span>已选 {mergeBefore||mergePicked.size} 条</span><span>{mergeChars} 字符 · 预计 {mergePreview.length} 条</span></div>
                        <button className="ui-btn ui-btn-primary mem-edit-save-btn" disabled={!mergePreview.length||mergeBefore<2} onClick={()=>setMergeConfirm(true)}>预览合并</button>
                    </div>}
                </div>
            </div>
        </div>;
    };

    const renderMemoryEntries = (type: MemoryEntry["type"], entries: MemoryEntry[], emptyText: string) => {
        const label = type === "core" ? "核心记忆" : "长期记忆";
        return (
            <>
                {selectedCharId&&type==="long_term"&&(memoryRunState(selectedCharId).historyPending||memoryRunState(selectedCharId).pending||memoryRunState(selectedCharId).error)&&<p className="menu-desc" role="status">{memoryRunState(selectedCharId).historyPending?"存在未补总结的旧历史，可选择日期范围手动提炼。 ":""}{memoryRunState(selectedCharId).pending?`待处理约 ${memoryRunState(selectedCharId).pending} 条事件。 `:""}{memoryRunState(selectedCharId).error||""} 自动请求有上限，失败后冷却；不会后台连续处理全部历史。</p>}
                {entries.length > 0 && (
                    <div className="mem-entry-toolbar">
                        <button
                            className="mem-entry-add-btn"
                            onClick={() => openCreateMemoryEditor(type)}
                        >
                            <Plus size={15} strokeWidth={1.8} />
                            <span>新增{label}</span>
                        </button>
                        <button
                            className="mem-entry-clear-btn"
                            onClick={() => setConfirmClearAll(true)}
                        >
                            <Trash2 size={15} strokeWidth={1.8} />
                            <span>清除{label}</span>
                        </button>
                    </div>
                )}
                {entryMenuId && (
                    <button
                        className="mem-entry-menu-backdrop"
                        aria-label="关闭菜单"
                        onClick={() => setEntryMenuId(null)}
                    />
                )}
                {entries.length === 0 ? (
                    <div className="mem-empty-card">
                        <p>{emptyText}</p>
                        <button className="mem-empty-add-btn" onClick={() => openCreateMemoryEditor(type)}>
                            <Plus size={14} />
                            <span>新增{label}</span>
                        </button>
                    </div>
                ) : (
                    entries.map(entry => (
                        <div
                            key={entry.id}
                            className={`g-card memory-report-card${entryMenuId === entry.id ? " is-menu-open" : ""}`}
                            onClick={() => {
                                if (entryMenuId) {
                                    setEntryMenuId(null);
                                    return;
                                }
                                setExpandedId(expandedId === entry.id ? null : entry.id);
                            }}
                        >
                            <div className="mem-report-head">
                                <span className="ts-11 text-secondary" style={{ letterSpacing: "1px" }}>[ DATE: {memoryDateLabel(entry) || `入库 ${relativeTime(entry.createdAt)}`} ]</span>
                                <div className="mem-report-actions">
                                    <span className={`mem-origin-badge ${isManualMemoryEntry(entry) ? "is-manual" : ""}`}>
                                        {isManualMemoryEntry(entry) ? "MANUAL" : "AUTO"}
                                    </span>
                                    {!entry.metadata?.summarySegments && !isManualMemoryEntry(entry) && <small title="旧总结没有逐条来源，删除原存档后请检查本条内容">旧总结</small>}
                                    <div className="mem-entry-menu-wrap">
                                        <button
                                            className="mem-entry-menu-btn"
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                setEntryMenuId(prev => prev === entry.id ? null : entry.id);
                                            }}
                                            title="更多"
                                        >
                                            <MoreHorizontal size={18} />
                                        </button>
                                        {entryMenuId === entry.id && (
                                            <div className="mem-entry-menu" onClick={event => event.stopPropagation()}>
                                                <button onClick={() => openEditMemoryEditor(entry)}>
                                                    <Edit3 size={13} />
                                                    <span>编辑</span>
                                                </button>
                                                <button
                                                    className="is-danger"
                                                    onClick={() => {
                                                        setEntryMenuId(null);
                                                        setConfirmDeleteEntryId(entry.id);
                                                    }}
                                                >
                                                    <Trash2 size={13} />
                                                    <span>删除</span>
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <div className="ts-12 leading-[1.7]" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                {expandedId === entry.id
                                    ? entry.content
                                    : entry.content.length > 100
                                        ? entry.content.slice(0, 100) + "..."
                                        : entry.content
                                }
                            </div>
                        </div>
                    ))
                )}
            </>
        );
    };


    const prepareSelectedSummary = async () => {
        if (!selectedCharId || summarizing) return;
        const selected = [...new Map([...shortTermEvents, ...sharedEvents].filter(e => (e.sourceApp !== "chat" || e.sourceDetail === "chat_offline") && pickedEntries.has(memorySelectionKey(e))).map(e => [timelineEntryKey(e), e])).values()];
        if (!selected.length) return showNotice("请先选择记录");
        setSummarizing(true);
        try {
            const result = await runSummarizationPipeline(selectedCharId, selectedChar?.name || "角色", { selectedEntries: selected, draftOnly: true });
            if (!result.draft) return showNotice(result.error || "提炼失败");
            const entry = result.draft;
            setMemoryEditor({ sourceApp: entry.sourceApp, type: "long_term", content: entry.content, occurredFrom: String(entry.metadata?.occurredFrom || ""), occurredTo: String(entry.metadata?.occurredTo || ""), metadata: entry.metadata, segments: entry.metadata?.summarySegments as SummarySegment[] });
            setSelecting(false); setPickedEntries(new Set());
        } catch (error) { showNotice(`提炼失败：${String(error)}`); }
        finally { setSummarizing(false); }
    };
    const refreshYoutubeMemory = async () => {
        if (summarizing) return;
        setSummarizing(true);
        try {
            if(!selectedCharId)return;
            const result=await batchSyncLiveMemory(selectedCharId);
            await loadDetailData(selectedCharId);
            showNotice(`同步 ${result.synced} 段，跳过已同步 ${result.skipped} 段${result.failed.length?`；${result.failed.length} 场失败，可重试`:""}`);
        } catch(error) { showNotice(`同步失败：${String(error)}`); }
        finally { setSummarizing(false); }
    };
    const renderSelectableTimeline = (events: NativeTimelineEntry[]) => {
        if(!selecting)return <MemoryTimeline events={events} userName={resolveUserIdentity(selectedCharId!)?.name||"用户"} activeTags={activeTimelineTags}/>;
        const groups=new Map<string,NativeTimelineEntry[]>();
        for(const e of events.filter(e=>(e.sourceApp!=="chat"||e.sourceDetail==="chat_offline")&&(!activeTimelineTags.size||activeTimelineTags.has(getMemoryEventSourceTag(e))))){const key=memorySelectionKey(e);groups.set(key,[...(groups.get(key)||[]),e]);}
        return <div className="flex flex-col gap-2">{[...groups].map(([key,rows])=>{const e=rows[0],checked=pickedEntries.has(key);return <button type="button" key={key} className="g-card text-left" role="checkbox" aria-checked={checked} onClick={()=>setPickedEntries(prev=>{const next=new Set(prev);if(next.has(key))next.delete(key);else next.add(key);return next;})} style={{display:"flex",alignItems:"flex-start",gap:10,padding:12,width:"100%",minWidth:0,boxSizing:"border-box"}}><span aria-hidden="true" style={{flexShrink:0,display:"grid",placeItems:"center",width:20,height:20,borderRadius:"50%",border:"1px solid currentColor",background:checked?"var(--c-accent)":"transparent"}}>{checked&&<Check size={14}/>}</span><span className="ts-14" style={{whiteSpace:"pre-wrap",minWidth:0,flex:1,overflowWrap:"anywhere",textAlign:"left",fontWeight:400,lineHeight:1.65}}><small className="ts-12">{e.timestamp.slice(0,10)} · {getMemoryEventSourceTag(e)}{rows.length>1?` · ${rows.length} 条关联记录`:""}</small><br/>{[...rows].sort((a,b)=>a.timestamp.localeCompare(b.timestamp)).map(r=>r.content).join("\n\n")}</span></button>;})}</div>;
    };

    // ── Detail View ──
    if (view === "detail" && selectedChar) {
        const id = selectedChar.id;
        const automaticConfig = loadMemoryConfig();
        const state = memoryRunState(id);
        const isRunning = Boolean(memoryRunSignal(id));
        const progressRows = [
            { label: "自动长期总结", count: getEventCounter(id), target: automaticConfig.summarizationEventInterval, unit: "条有效事件", enabled: automaticConfig.autoSummarizeEnabled },
            { label: "自动核心总结", count: getCoreMemoryCounter(id), target: automaticConfig.coreSummarizationInterval, unit: "批长期记忆", enabled: automaticConfig.autoBuildCoreEnabled },
        ];
        return (
            <div className="flex flex-col absolute inset-0 overflow-hidden" style={{ padding: "0 16px" }}>
                {/* Content */}
                <div className="memory-detail-scroll flex-1 overflow-y-auto flex flex-col gap-2 min-h-0">
                    <section className="g-card" aria-label="自动总结进度" style={{padding:12,marginTop:12}}>
                        <strong className="ts-14">自动总结进度</strong>
                        <div aria-live="polite">
                            {progressRows.map(({label,count,target,unit,enabled}) => {
                                const remaining = Math.max(0, target - count);
                                const progress = remaining > 0 ? `还差 ${remaining} ${unit}` : "已达阈值";
                                const status = !enabled ? "已关闭" : state.paused ? "已暂停" : remaining > 0 ? "" : isRunning ? "记忆任务进行中" : (state.retryAfter ?? 0) > Date.now() ? "冷却中" : "等待调度";
                                return <p key={label} className="ts-12" style={{marginTop:6}}>{label}：已累计 {count} / {target} {unit} · {progress}{status ? ` · ${status}` : ""}</p>;
                            })}
                        </div>
                        {state.error && <p className="ts-12 text-secondary" style={{marginTop:6}}>最近提示：{state.error}</p>}
                        <p className="ts-12 text-secondary" style={{marginTop:6}}>这里显示实际触发计数，不是下方历史记录的总条数。</p>
                    </section>
                    {(activeTab === "short" || activeTab === "shared") && <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "12px 0" }}>
                        <button className="ui-btn" onClick={() => setChatSelectionOpen(true)} disabled={summarizing || selecting}>选择 Chat 提炼</button>
                        <button className="ui-btn" disabled={summarizing} onClick={() => { setSelecting(v => !v); setPickedEntries(new Set()); }}>{selecting ? "取消选择" : "选择其他事件"}</button>
                        {selecting && <button className="ui-btn ui-btn-primary" disabled={!pickedEntries.size || summarizing} onClick={prepareSelectedSummary}>{summarizing ? "提炼中…" : `提炼所选 ${pickedEntries.size} 条`}</button>}
                        {!selecting && <button className="ui-btn" disabled={summarizing} onClick={refreshYoutubeMemory}>{summarizing ? "同步中…" : "同步直播记忆"}</button>}
                    </div>}
                    {selecting && <p className="ts-12 text-secondary">按完整事件选择，下方展示事件全文。生成草稿后可编辑、确认保存；取消不改变自动总结进度。</p>}
                    <MemoryDetailBoundary>
                    {loading ? (
                        <p className="text-center ts-14 mt-10 text-secondary">
                            加载中...
                        </p>
                    ) : activeTab === "short" ? (
                        /* ── Short-term: card view ── */
                        <>
                            {renderSelectableTimeline(shortTermEvents)}
                        </>
                    ) : activeTab === "shared" ? (
                        /* ── Shared events: card view ── */
                        sharedEvents.length === 0 ? (
                            <p className="text-center ts-14 mt-10 text-secondary">
                                暂无共享事件。朋友圈、群聊、共享访谈及世界线的多人或公开事件会显示在这里。
                            </p>
                        ) : (
                            renderSelectableTimeline(sharedEvents)
                        )
                    ) : activeTab === "core" ? (
                        renderMemoryEntries("core", coreEntries, "暂无核心记忆。长期记忆累计到设定条数后会自动提炼，也可以手动新增。")
                    ) : (
                        /* ── Long-term: Summarized Memories ── */
                        renderMemoryEntries("long_term", longTermEntries, "暂无长期记忆。点击设置页的手动总结，或直接新增一条记忆。")
                    )}
                    </MemoryDetailBoundary>
                </div>

                {/* Bottom tab bar — floating above bottom */}
                <div className="chat-tab-bar" style={{ position: "absolute", bottom: 40, left: 40, right: 40, zIndex: 10, borderRadius: 28, borderTop: "none", padding: "10px 0" }}>
                    {([
                        { key: "short" as const, icon: Clock, label: "短期" },
                        { key: "shared" as const, icon: Users, label: "共享事件" },
                        { key: "long" as const, icon: Archive, label: "长期" },
                        { key: "core" as const, icon: Archive, label: "核心" },
                    ]).map(tab => (
                        <button
                            key={tab.key}
                            className={`chat-tab${activeTab === tab.key ? " chat-tab-active" : ""}`}
                            onClick={() => {
                                setActiveTab(tab.key);
                                setEntryMenuId(null);
                            }}
                        >
                            <tab.icon size={18} />
                            <span>{tab.label}</span>
                        </button>
                    ))}
                </div>

                {filterOpen && timelineFilterVisible ? (
                    <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => onFilterOpenChange?.(false)}>
                        <div className="modal-sheet memory-timeline-filter-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                            <div className="modal-header" data-ui="modal-header">
                                <span style={{ width: 28 }} />
                                <h3 className="modal-title">筛选记忆来源</h3>
                                <button className="modal-header-btn modal-header-btn-muted" onClick={() => onFilterOpenChange?.(false)} aria-label="关闭筛选">
                                    <X size={18} />
                                </button>
                            </div>
                            <div className="modal-body modal-body-tight" data-ui="modal-body">
                                <div className="memory-timeline-filter-list">
                                    <button
                                        type="button"
                                        className="memory-timeline-filter-option"
                                        data-selected={activeTimelineTags.size === 0 ? "" : undefined}
                                        onClick={() => setActiveTimelineTags(new Set())}
                                    >
                                        <span>全部</span>
                                        <span className="memory-timeline-filter-option-meta">
                                            {filterEvents.length}
                                            {activeTimelineTags.size === 0 ? <Check size={17} /> : null}
                                        </span>
                                    </button>
                                    {timelineTagCounts.map(([tag, count]) => {
                                        const selected = activeTimelineTags.has(tag);
                                        return (
                                            <button
                                                key={tag}
                                                type="button"
                                                className="memory-timeline-filter-option"
                                                data-selected={selected ? "" : undefined}
                                                aria-pressed={selected}
                                                onClick={() => setActiveTimelineTags(prev => {
                                                    const next = new Set(prev);
                                                    if (next.has(tag)) next.delete(tag);
                                                    else next.add(tag);
                                                    return next;
                                                })}
                                            >
                                                <span>{tag}</span>
                                                <span className="memory-timeline-filter-option-meta">
                                                    {count}
                                                    {selected ? <Check size={17} /> : null}
                                                </span>
                                            </button>
                                        );
                                    })}
                                    {timelineTagCounts.length === 0 ? (
                                        <p className="memory-timeline-filter-empty">当前页面暂无可筛选的记忆事件</p>
                                    ) : null}
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}

                {renderMergeSheet()}

                {/* Manual memory editor */}
                {chatSelectionOpen && <ChatMemorySelector characterId={selectedCharId!} onClose={() => setChatSelectionOpen(false)} onNotice={showNotice} onDraft={entry => {
                    setChatSelectionOpen(false);
                    setMemoryEditor({sourceApp:entry.sourceApp,sourceMessageIds:entry.sourceMessageIds,type:'long_term',content:entry.content,occurredFrom:String(entry.metadata?.occurredFrom || ''),occurredTo:String(entry.metadata?.occurredTo || ''),metadata:entry.metadata});
                }}/>}
                {memoryEditor && (() => {
                    const isCore = memoryEditor.type === "core";
                    const isEdit = Boolean(memoryEditor.entry);
                    const title = `${isEdit ? "编辑" : "新增"}${isCore ? "核心记忆" : "长期记忆"}`;
                    const placeholder = isCore
                        ? "记录稳定、长期影响角色判断的事实，例如关系身份、重大约定、长期设定。"
                        : "记录一次重要事件、承诺、偏好、关系变化，后续对话会参考。";
                    const contentLength = memoryEditor.content.trim().length;
                    const limit=memoryContentLimit(memoryEditor.type);
                    const overLimit = contentLength > limit;
                    const partCount=splitMemoryText(memoryEditor.content,limit).length;
                    return (
                        <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => savingMemory ? undefined : setMemoryEditor(null)}>
                            <div className="modal-sheet mem-edit-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                                <div className="modal-header" data-ui="modal-header">
                                    <button
                                        className="modal-header-btn modal-header-btn-muted"
                                        onClick={() => setMemoryEditor(null)}
                                        disabled={savingMemory}
                                    >
                                        <X size={18} />
                                    </button>
                                    <h3 className="modal-title">{title}</h3>
                                    <button
                                        className="modal-header-btn modal-header-btn-action"
                                        onClick={handleSaveManualMemory}
                                        disabled={savingMemory || !contentLength}
                                    >
                                        <Check size={18} />
                                    </button>
                                </div>
                                <div className="modal-body mem-edit-body" data-ui="modal-body">
                                    {!isCore && <div style={{ display: "grid", gap: 8, marginBottom: 12 }}>
                                        <label>发生时间（可选）</label>
                                        <input className="ui-input" aria-label="发生开始时间" placeholder="开始：2026-08 或 2026-08-08" value={memoryEditor.occurredFrom || ""} onChange={e => setMemoryEditor(prev => prev ? { ...prev, occurredFrom: e.target.value } : prev)} />
                                        <input className="ui-input" aria-label="发生结束时间" placeholder="结束（可留空）" value={memoryEditor.occurredTo || ""} onChange={e => setMemoryEditor(prev => prev ? { ...prev, occurredTo: e.target.value } : prev)} />
                                        <small>这是经历发生的时间；留空表示时间未指定。</small>
                                    </div>}
                                    {memoryEditor.segments?.length ? memoryEditor.segments.map((segment, index) => <div key={index} style={{ marginBottom: 10 }}>
                                        <small>{segment.sourceKeys.length ? "关联来源的记忆段落" : "记忆段落"} {index + 1}</small>
                                        <textarea className="ui-textarea" style={{ minHeight: 110 }} value={segment.content} disabled={savingMemory} onChange={event => { const value = event.target.value; setMemoryEditor(prev => { if (!prev) return prev; const segments = prev.segments!.map((s,i) => i === index ? { ...s, content: value } : s); return { ...prev, segments, content: joinMemorySegments(segments) }; }); }} />
                                    </div>) : <textarea
                                        className="ui-textarea mem-edit-textarea"
                                        value={memoryEditor.content}
                                        placeholder={placeholder}
                                        disabled={savingMemory}
                                        onChange={event => setMemoryEditor(prev => prev ? { ...prev, content: event.target.value } : prev)}
                                    />}
                                    <div className={`mem-edit-footer ${overLimit ? "is-over-limit" : ""}`}>
                                        <span>{isCore ? "CORE" : "LONG TERM"}</span>
                                        <span>{contentLength} 字 · 每条最多 {limit} 字{overLimit?`，保存时拆为至少 ${partCount} 条`:""}</span>
                                    </div>
                                    <button
                                        className="ui-btn ui-btn-primary mem-edit-save-btn"
                                        onClick={handleSaveManualMemory}
                                        disabled={savingMemory || !contentLength}
                                    >
                                        {savingMemory ? "保存中..." : overLimit?"拆分保存记忆":"保存记忆"}
                                    </button>
                                </div>
                            </div>
                        </div>
                    );
                })()}

                {/* Confirm delete single entry */}
                {confirmDeleteEntryId && (
                    <ConfirmDialog
                        title="确认删除？"
                        message="删除记忆条目后无法恢复。是否继续？"
                        icon={AlertCircle}
                        variant="danger"
                        confirmLabel="确认删除"
                        onConfirm={() => {
                            handleDeleteEntry(confirmDeleteEntryId);
                            setConfirmDeleteEntryId(null);
                        }}
                        onCancel={() => setConfirmDeleteEntryId(null)}
                    />
                )}

                {/* Confirm clear all long-term entries */}
                {confirmClearAll && (
                    <ConfirmDialog
                        title="确认清除？"
                        message={activeTab === "core" ? "将清除该角色所有核心记忆，此操作无法恢复。" : "将清除该角色所有长期记忆，此操作无法恢复。"}
                        icon={AlertCircle}
                        variant="danger"
                        confirmLabel="确认清除"
                        onConfirm={() => {
                            handleClearEntries(activeTab === "core" ? "core" : "long_term");
                            setConfirmClearAll(false);
                        }}
                        onCancel={() => setConfirmClearAll(false)}
                    />
                )}
            </div>
        );
    }

    // ── Settings View ──
    if (view === "settings") {
        const currentPrompt = editingPrompt ?? config.summarizationPrompt ?? DEFAULT_SUMMARIZATION_PROMPT;
        const currentCorePrompt = editingCorePrompt ?? config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT;
        const isModified = currentPrompt !== (config.summarizationPrompt ?? DEFAULT_SUMMARIZATION_PROMPT);
        const isDefault = (config.summarizationPrompt ?? DEFAULT_SUMMARIZATION_PROMPT) === DEFAULT_SUMMARIZATION_PROMPT;
        const isCoreModified = currentCorePrompt !== (config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT);
        const isCoreDefault = (config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT) === DEFAULT_CORE_MEMORY_PROMPT;

        return (
            <div className="page-menu memory-settings-menu">
                {/* Manual summarize */}
                {selectedCharId && (
                    <>
                        <p className="menu-group-desc mx-2">手动操作</p>
                        <div className="menu-group">
                            <div className="menu-item">
                                <MemorySettingsIcon icon={Zap} color={BINDING_ACCENTS.memory} />
                                <div className="menu-label-group">
                                    <span className="menu-label">长期记忆手动总结</span>
                                    <span className="menu-desc">将新产生的事件整理为长期记忆</span>
                                </div>
                                <div className="menu-right">
                                    <button
                                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                        onClick={() => setSummarizeRangeOpen(true)}
                                        disabled={summarizing}
                                    >
                                        <Zap size={12} className="mr-1" />
                                        {summarizing ? "处理中..." : "总结"}
                                    </button>
                                </div>
                            </div>
                            <div className="menu-item">
                                <MemorySettingsIcon icon={Brain} color={BINDING_ACCENTS.embedding} />
                                <div className="menu-label-group">
                                    <span className="menu-label">核心记忆手动总结</span>
                                    <span className="menu-desc">将长期记忆整理为核心记忆</span>
                                </div>
                                <div className="menu-right">
                                    <button
                                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                        onClick={handleManualRebuildCore}
                                        disabled={rebuildingCore}
                                    >
                                        <Archive size={12} className="mr-1" />
                                        {rebuildingCore ? "处理中..." : "重建"}
                                    </button>
                                </div>
                            </div>
                        </div>

                        {summarizeRangeOpen ? (
                            <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setSummarizeRangeOpen(false)}>
                                <div className="modal-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                                    <div className="modal-header" data-ui="modal-header">
                                        <button className="modal-header-btn modal-header-btn-muted" onClick={() => setSummarizeRangeOpen(false)}><X size={18} /></button>
                                        <h3 className="modal-title">选择总结范围</h3>
                                        <span style={{ width: 44 }} />
                                    </div>
                                    <div className="modal-body modal-body-tight" data-ui="modal-body">
                                        <p className="menu-desc" style={{padding:12}}>每次最多1组（80个完整事件、约16000字素材）。只处理未总结的部分；再次选择同一范围可继续。关闭本窗口不会发起请求。</p>
                                        <div className="menu-group">
                                            {SUMMARIZE_RANGE_OPTIONS.map(option => (
                                                <button
                                                    key={String(option.value)}
                                                    type="button"
                                                    className="menu-item w-full text-left"
                                                    onClick={() => void handleManualSummarize(option.value)}
                                                >
                                                    <div className="menu-label-group">
                                                        <span className="menu-label">{option.label}</span>
                                                        {option.desc ? <span className="menu-desc">{option.desc}</span> : null}
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ) : null}
                    </>
                )}

                {selectedCharId&&<div className="menu-group" style={{padding:12,display:'grid',gap:8}}>
                    <p className="menu-desc" role="status">{memoryRunState(selectedCharId).paused?'该角色总结已暂停。':'每轮最多请求1组，完成后不连续追历史。'}{memoryRunState(selectedCharId).pending?` 剩余约 ${memoryRunState(selectedCharId).pending} 个事件。`:''}{memoryRunState(selectedCharId).rangeFrom?` 最近一组：${memoryRunState(selectedCharId).rangeFrom?.slice(0,10)} 至 ${memoryRunState(selectedCharId).rangeTo?.slice(0,10)}。`:''}{memoryRunState(selectedCharId).historyPending?' 旧历史仍保留，可选择范围手动继续。':''}{memoryRunState(selectedCharId).error||''}</p>
                    <button className="ui-btn" onClick={()=>memoryRunState(selectedCharId).paused?resumeMemoryRun(selectedCharId):pauseMemoryRun(selectedCharId)}>{memoryRunState(selectedCharId).paused?'恢复自动总结（下次活动时检查）':'暂停总结／取消当前请求'}</button>
                </div>}
                {/* Memory source filter — one entry row, full picker lives in a bottom sheet */}
                <p className="menu-group-desc mx-2">记忆来源</p>
                <div className="menu-group">
                    <button type="button" className="menu-item" onClick={() => setSourcePickerOpen(true)}>
                        <MemorySettingsIcon icon={Filter} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">记忆来源</span>
                            <span className="menu-desc">选择哪些内容参与记忆</span>
                        </div>
                        <div className="menu-right">
                            <span className="menu-desc mr-1">{disabledSourceCount === 0 ? "全部开启" : `已关闭 ${disabledSourceCount} 项`}</span>
                            <ChevronRight size={16} />
                        </div>
                    </button>
                </div>

                {sourcePickerOpen ? (
                    <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setSourcePickerOpen(false)}>
                        <div className="modal-sheet memory-source-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                            <div className="modal-header" data-ui="modal-header">
                                <span style={{ width: 28 }} />
                                <h3 className="modal-title">记忆来源</h3>
                                <button className="modal-header-btn modal-header-btn-muted" onClick={() => setSourcePickerOpen(false)}><X size={18} /></button>
                            </div>
                            <div className="modal-body modal-body-tight" data-ui="modal-body">
                                <div className="memory-source-chips" style={{ "--chip-accent": BINDING_ACCENTS.memory } as CSSProperties}>
                                    {MEMORY_SOURCE_OPTIONS.map(source => {
                                        const allowed = config.shortTermAllowedSources ?? {};
                                        const isChecked = allowed[source.key] !== false;
                                        return (
                                            <button
                                                key={source.key}
                                                type="button"
                                                className="memory-source-chip"
                                                data-off={isChecked ? undefined : ""}
                                                aria-pressed={isChecked}
                                                onClick={() => {
                                                    const next = {
                                                        ...config,
                                                        shortTermAllowedSources: { ...allowed, [source.key]: !isChecked },
                                                    };
                                                    setConfig(next);
                                                    saveMemoryConfig(next);
                                                }}
                                            >
                                                {source.label}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}

                {/* Feature toggles */}
                <p className="menu-group-desc mx-2">自动化</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Clock} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期记忆自动总结</span>
                            <span className="menu-desc">每隔一定条数自动将新事件整理为长期记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.autoSummarizeEnabled ?? true} onChange={(v) => {
                                const next = { ...config, autoSummarizeEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Brain} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">核心记忆自动总结</span>
                            <span className="menu-desc">每隔一定条数长期记忆，自动整理为核心记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.autoBuildCoreEnabled ?? true} onChange={(v) => {
                                const next = { ...config, autoBuildCoreEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Search} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">向量召回</span>
                            <span className="menu-desc">长期记忆超出预算时，通过 embedding 按相关性检索</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.vectorRecallEnabled ?? true} onChange={(v) => {
                                const next = { ...config, vectorRecallEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                </div>

                {/* Token budget sliders */}
                <p className="menu-group-desc mx-2">控制截断量</p>
                <div className="menu-group">
                    <MemorySettingsSliderItem
                        icon={Users}
                        color={BINDING_ACCENTS.voice}
                        label="短期记忆+最近上下文"
                        desc="聊天历史、朋友圈、群聊与跨应用近期事件截断量"
                        value={config.shortTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.shortTermTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.shortTermTokenBudget}
                        onChange={value => saveBudget("shortTermTokenBudget", value)}
                    />
                    <MemorySettingsSliderItem
                        icon={Archive}
                        color={BINDING_ACCENTS.memory}
                        label="长期记忆"
                        desc="总结记忆注入量"
                        value={config.longTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.longTermTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.longTermTokenBudget}
                        onChange={value => saveBudget("longTermTokenBudget", value)}
                    />
                    <MemorySettingsSliderItem
                        icon={Brain}
                        color={BINDING_ACCENTS.embedding}
                        label="核心记忆"
                        desc="高优先级里程碑注入量"
                        value={config.coreMemoryTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.coreMemoryTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.coreMemoryTokenBudget}
                        onChange={value => saveBudget("coreMemoryTokenBudget", value)}
                    />
                </div>

                {/* Summarization interval */}
                <p className="menu-group-desc mx-2">自动总结间隔</p>
                <div className="menu-group">
                    <MemorySettingsSliderItem
                        icon={Clock}
                        color={BINDING_ACCENTS.api}
                        label="总结间隔"
                        desc="每 N 条事件自动触发总结"
                        value={config.summarizationEventInterval ?? 50}
                        min={10}
                        max={200}
                        step={10}
                        onChange={saveInterval}
                    />
                    <MemorySettingsSliderItem
                        icon={Brain}
                        color={BINDING_ACCENTS.embedding}
                        label="核心记忆总结间隔"
                        desc="每 N 条长期记忆自动触发核心记忆总结"
                        value={config.coreSummarizationInterval ?? 5}
                        min={1}
                        max={20}
                        step={1}
                        onChange={saveCoreInterval}
                    />
                </div>

                <p className="menu-group-desc mx-2">已提炼原文保留</p>
                <div className="menu-group">
                    <MemorySettingsSliderItem icon={Clock} color={BINDING_ACCENTS.api}
                        label="自动提炼原文保留" desc="最近日常事件；普通聊天每轮计 2，原文不删除"
                        value={config.automaticRawRetention ?? 200} min={0} max={400} step={10}
                        onChange={value => saveRawRetention("automaticRawRetention", value)} />
                    <MemorySettingsSliderItem icon={Archive} color={BINDING_ACCENTS.memory}
                        label="手动提炼原文保留" desc="最近手动及独立事件；有效总结未召回时仍可读取原文"
                        value={config.manualRawRetention ?? 40} min={0} max={200} step={5}
                        onChange={value => saveRawRetention("manualRawRetention", value)} />
                </div>

                {/* Summarization Prompt Editor */}
                <p className="menu-group-desc mx-2">长期记忆提示词</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={FileText} color={BINDING_ACCENTS.preset} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期记忆总结提示词</span>
                            <span className="menu-desc">
                                变量：{"{{char}}"} 角色、{"{{earliest}}"} 起始时间、{"{{latest}}"} 结束时间、{"{{events}}"} 记录集合
                            </span>
                        </div>
                        {!isDefault && (
                            <div className="menu-right">
                                <button onClick={handleResetPrompt} className="menu-label menu-label-danger ts-12 underline">
                                    恢复默认
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="px-4 pb-4 flex flex-col gap-3">
                        <textarea
                            value={currentPrompt}
                            onChange={e => setEditingPrompt(e.target.value)}
                            className="ui-textarea w-full min-h-[200px] ts-14 leading-relaxed resize-y"
                        />
                        {isModified && (
                            <button
                                onClick={handleSavePrompt}
                                className="ui-btn ui-btn-primary p-2.5 w-full"
                            >
                                <Zap size={14} className="mr-1.5" /> 保存提词配置
                            </button>
                        )}
                    </div>
                </div>

                <p className="menu-group-desc mx-2">核心记忆提示词</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={FileText} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">核心记忆总结提示词</span>
                            <span className="menu-desc">
                                变量：{"{{char}}"} 角色、{"{{earliest}}"} 起始时间、{"{{latest}}"} 结束时间、{"{{events}}"} 长期记忆集合
                            </span>
                        </div>
                        {!isCoreDefault && (
                            <div className="menu-right">
                                <button onClick={handleResetCorePrompt} className="menu-label menu-label-danger ts-12 underline">
                                    恢复默认
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="px-4 pb-4 flex flex-col gap-3">
                        <textarea
                            value={currentCorePrompt}
                            onChange={e => setEditingCorePrompt(e.target.value)}
                            className="ui-textarea w-full min-h-[200px] ts-14 leading-relaxed resize-y"
                        />
                        {isCoreModified && (
                            <button
                                onClick={handleSaveCorePrompt}
                                className="ui-btn ui-btn-primary p-2.5 w-full"
                            >
                                <Archive size={14} className="mr-1.5" /> 保存核心记忆提词配置
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    // ── Character List View ──
    return (
        <div className="mem-picker">
            <div className="mem-picker-card">
                <p className="mem-picker-cover-title">Every moment we shared becomes a timeless memory</p>
                <div className="mem-picker-divider"><span>✦</span></div>
                <div className="mem-picker-cover-wrap">
                    {"MEMORY".split("").map((ch, i) => (
                        <span key={i} className={`mem-picker-cover-letter mem-picker-letter-${i}`}>{ch}</span>
                    ))}
                    <div className="mem-picker-cover-clip">
                        {(() => {
                            const coverSrc = pickedCharId
                                ? (characters.find(c => c.character.id === pickedCharId)?.character.avatar || "")
                                : (resolveUserIdentity()?.avatarUrl || "");
                            return coverSrc ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                    src={coverSrc}
                                    alt=""
                                    className="mem-picker-cover"
                                    draggable={false}
                                />
                            ) : null;
                        })()}
                    </div>
                </div>

                <div className="mem-picker-body">
                    <p className="mem-picker-prompt">
                        你想查看谁的记忆呢？<br />
                        <span className="mem-picker-hint">点击TA的卡片查看吧</span>
                    </p>

                    <div className="mem-picker-chips">
                        {characters.map(({ character }) => (
                            <button
                                key={character.id}
                                className="ui-chip"
                                {...(pickedCharId === character.id ? { "data-selected": "" } : {})}
                                onClick={() => setPickedCharId(pickedCharId === character.id ? null : character.id)}
                            >
                                {character.name}
                            </button>
                        ))}
                    </div>

                    <div className="mem-picker-tear">
                        <div className="mem-picker-tear-line"><span>✦</span></div>
                    </div>

                    <div className="mem-picker-action">
                        <button
                            className="ui-chip ui-chip-lg"
                            {...(pickedCharId ? { "data-selected": "" } : {})}
                            onClick={() => pickedCharId && handleSelectChar(loadCharacters().find(c => c.id === pickedCharId)!)}
                        >
                            查看TA的记忆
                        </button>
                    </div>

                    <div className="mem-picker-footer">
                        <span>OBSERVER · 记忆观察员</span>
                        <span>{characters.length} PROFILES · {characters.reduce((s, c) => s + c.shortTermCount + c.coreCount + c.longTermCount, 0)} RECORDS</span>
                        <span>{new Date().toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })}</span>
                    </div>
                </div>
            </div>
        </div>
    );
}

