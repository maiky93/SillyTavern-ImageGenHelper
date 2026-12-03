import { extension_settings, getContext } from '../../../extensions.js';
import {
    saveSettingsDebounced,
    eventSource,
    event_types,
    getRequestHeaders,
} from '../../../../script.js';

const EXTENSION_NAME = 'SillyTavern-ImageGenHelper';
const EXTENSION_FOLDER = `scripts/extensions/third-party/${EXTENSION_NAME}`;

const SECTIONS = [
    { key: 'rules', label: 'Rules', heading: '## Rules:', icon: 'fa-gavel', triggerPlaceholder: 'e.g. Always Include' },
    { key: 'hints', label: 'Hints', heading: '## Hints:', icon: 'fa-lightbulb', triggerPlaceholder: 'e.g. When Outdoors' },
    { key: 'suggestions', label: 'Suggestions', heading: '## Suggestions:', icon: 'fa-sparkles', triggerPlaceholder: 'e.g. Lighting Style' },
];

const DEFAULT_SETTINGS = {
    library: {
        rules: [],
        hints: [],
        suggestions: [],
    },
    profiles: [
        {
            id: 'default_profile',
            name: 'Default',
            rules: [],
            hints: [],
            suggestions: [],
        },
    ],
    activeProfileId: 'default_profile',
    customizeMode: 'easy', // 'easy' | 'advanced'
    windowState: {
        width: null,
        height: null,
        top: null,
        left: null,
    },
};

// Session-only UI state (always starts on 'profiles' tab in a new session)
let currentTab = 'profiles';
let inlinePromptMode = null; // null | 'new' | 'rename'
let pendingDeleteProfileId = null;
let windowInitialized = false;
let charCardObserver = null;

/* ============================================================
   Utilities & Settings Helpers
   ============================================================ */

function generateId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getSettings() {
    if (!extension_settings[EXTENSION_NAME]) {
        extension_settings[EXTENSION_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = extension_settings[EXTENSION_NAME];
    if (!s.library) s.library = { rules: [], hints: [], suggestions: [] };
    for (const sec of SECTIONS) {
        if (!Array.isArray(s.library[sec.key])) s.library[sec.key] = [];
    }
    if (!Array.isArray(s.profiles)) s.profiles = [];
    for (const p of s.profiles) {
        for (const sec of SECTIONS) {
            if (!Array.isArray(p[sec.key])) p[sec.key] = [];
        }
    }
    if (!s.customizeMode) s.customizeMode = 'easy';
    if (!s.windowState) s.windowState = { width: null, height: null, top: null, left: null };
    return s;
}

function getActiveProfile() {
    const s = getSettings();
    if (!s.profiles.length) return null;
    const found = s.profiles.find(p => p.id === s.activeProfileId);
    if (found) return found;
    s.activeProfileId = s.profiles[0].id;
    return s.profiles[0];
}

function saveSettings() {
    saveSettingsDebounced();
}

/**
 * Resolve effective trigger/action for a profile item.
 * Uncustomized items stay synced with their source library item if it still exists.
 */
function resolveProfileItem(sectionKey, item) {
    if (!item.customized && item.sourceId) {
        const libItem = getSettings().library[sectionKey].find(l => l.id === item.sourceId);
        if (libItem) {
            return {
                trigger: libItem.trigger,
                action: libItem.action,
            };
        }
    }
    return {
        trigger: item.trigger ?? '',
        action: item.action ?? '',
    };
}

/* ============================================================
   Markdown Formatting & Character Description Integration
   ============================================================ */

function formatItemLine(trigger, action) {
    const t = String(trigger ?? '').trim();
    const a = String(action ?? '').trim();
    if (!t && !a) return null;
    if (t && a) return `- ${t}: "${a}"`;
    if (t) return `- ${t}`;
    return `- "${a}"`;
}

function buildImageGenBlock(profile) {
    if (!profile) return '';
    const sectionBlocks = [];

    for (const sec of SECTIONS) {
        const items = profile[sec.key] || [];
        const lines = [];
        for (const item of items) {
            const { trigger, action } = resolveProfileItem(sec.key, item);
            const line = formatItemLine(trigger, action);
            if (line) lines.push(line);
        }
        if (lines.length > 0) {
            sectionBlocks.push(`${sec.heading}\n${lines.join('\n')}`);
        }
    }

    if (sectionBlocks.length === 0) return '';
    return `# Image Generation:\n${sectionBlocks.join('\n')}`;
}

/**
 * Regex matching the `# Image Generation:` block from its heading through
 * all subsequent lines until either the next top-level `# ` heading or EOF.
 */
const IMAGE_GEN_BLOCK_REGEX = /(?:^|\r?\n)[ \t]*# Image Generation:[ \t]*(?:\r?\n(?!\s*#[ \t]+)[^\r\n]*)*/i;

function hasImageGenBlock(description) {
    return IMAGE_GEN_BLOCK_REGEX.test(description || '');
}

function stripImageGenBlock(description) {
    if (!description) return '';
    const stripped = description.replace(IMAGE_GEN_BLOCK_REGEX, '');
    return stripped
        .replace(/^\r?\n+/, '')
        .replace(/\n{3,}/g, '\n\n')
        .trimEnd();
}

function upsertImageGenBlock(description, block) {
    const cleaned = stripImageGenBlock(description || '');
    if (!block) return cleaned;
    if (!cleaned) return block;
    return `${cleaned}\n\n${block}`;
}

/**
 * Determine which character is currently targeted.
 * Prefers the character currently open in the character card editor (#avatar_url_pole),
 * falling back to the active chat character (context.characterId).
 */
function getTargetCharacter() {
    const context = getContext();
    const characters = context?.characters;
    if (!Array.isArray(characters) || characters.length === 0) return null;

    const editorAvatar = $('#avatar_url_pole').val();
    if (editorAvatar) {
        const idx = characters.findIndex(c => c && c.avatar === editorAvatar);
        if (idx !== -1) {
            return { character: characters[idx], index: idx, inEditor: true };
        }
    }

    const activeId = context.characterId;
    if (activeId !== undefined && activeId !== null && characters[activeId]) {
        const char = characters[activeId];
        const inEditor = $('#avatar_url_pole').val() === char.avatar;
        return { character: char, index: activeId, inEditor };
    }

    return null;
}

function readCharacterDescription(target) {
    if (!target) return '';
    const textarea = $('#description_textarea');
    if (target.inEditor && textarea.length) {
        return String(textarea.val() ?? '');
    }
    return String(target.character.description ?? target.character.data?.description ?? '');
}

async function writeCharacterDescription(target, newDescription) {
    const { character, inEditor } = target;

    // Update in-memory character object
    character.description = newDescription;
    if (character.data) {
        character.data.description = newDescription;
    }

    // Sync character card textarea if this character is open in the editor
    const textarea = $('#description_textarea');
    if (inEditor && textarea.length) {
        textarea.val(newDescription).trigger('input');
    }

    // Persist via SillyTavern's character attribute merge endpoint
    const response = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            avatar: character.avatar,
            description: newDescription,
            data: {
                description: newDescription,
            },
        }),
    });

    if (!response.ok) {
        throw new Error(`Server returned ${response.status}`);
    }
}

async function handleAddToCharacter() {
    const target = getTargetCharacter();
    if (!target) {
        toastr.warning('No character selected. Open a character card or chat first.', 'Image Gen Helper');
        return;
    }

    const profile = getActiveProfile();
    if (!profile) {
        toastr.warning('No profile loaded. Create or load a profile first.', 'Image Gen Helper');
        return;
    }

    const block = buildImageGenBlock(profile);
    if (!block) {
        toastr.warning(`Profile "${profile.name}" has no rules, hints, or suggestions configured.`, 'Image Gen Helper');
        return;
    }

    const currentDesc = readCharacterDescription(target);
    const wasReplacing = hasImageGenBlock(currentDesc);
    const updatedDesc = upsertImageGenBlock(currentDesc, block);

    try {
        await writeCharacterDescription(target, updatedDesc);
        toastr.success(
            wasReplacing
                ? `Updated Image Generation section on ${target.character.name} (${profile.name}).`
                : `Added Image Generation section to ${target.character.name} (${profile.name}).`,
            'Image Gen Helper',
        );
        updateFooterTargetDisplay();
    } catch (err) {
        console.error(`[${EXTENSION_NAME}] Failed to update character description:`, err);
        toastr.error(`Failed to save character description: ${err.message}`, 'Image Gen Helper');
    }
}

async function handleRemoveFromCharacter() {
    const target = getTargetCharacter();
    if (!target) {
        toastr.warning('No character selected. Open a character card or chat first.', 'Image Gen Helper');
        return;
    }

    const currentDesc = readCharacterDescription(target);
    if (!hasImageGenBlock(currentDesc)) {
        toastr.info(`${target.character.name} does not have an Image Generation section.`, 'Image Gen Helper');
        return;
    }

    const updatedDesc = stripImageGenBlock(currentDesc);

    try {
        await writeCharacterDescription(target, updatedDesc);
        toastr.success(`Removed Image Generation section from ${target.character.name}.`, 'Image Gen Helper');
        updateFooterTargetDisplay();
    } catch (err) {
        console.error(`[${EXTENSION_NAME}] Failed to remove section from character description:`, err);
        toastr.error(`Failed to save character description: ${err.message}`, 'Image Gen Helper');
    }
}

/* ============================================================
   Floating Window Construction, Dragging, & Resizing
   ============================================================ */

function applyInitialWindowGeometry($win) {
    const s = getSettings();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Default size: 60% of the screen size
    const defaultW = Math.max(480, Math.round(vw * 0.6));
    const defaultH = Math.max(400, Math.round(vh * 0.6));

    let width = s.windowState.width || defaultW;
    let height = s.windowState.height || defaultH;

    width = Math.min(Math.max(width, 480), Math.round(vw * 0.96));
    height = Math.min(Math.max(height, 400), Math.round(vh * 0.94));

    let left = s.windowState.left !== null ? s.windowState.left : Math.round((vw - width) / 2);
    let top = s.windowState.top !== null ? s.windowState.top : Math.round((vh - height) / 2);

    // Clamp to keep window reachable within viewport
    left = Math.max(8, Math.min(left, vw - Math.min(width, 160)));
    top = Math.max(8, Math.min(top, vh - 60));

    $win.css({
        width: `${width}px`,
        height: `${height}px`,
        left: `${left}px`,
        top: `${top}px`,
    });
}

function setupDragAndResize($win) {
    const header = $win.find('.igh-header')[0];
    const resizeHandle = $win.find('.igh-resize-handle')[0];

    // Dragging by header
    header.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        e.preventDefault();
        header.setPointerCapture(e.pointerId);

        const rect = $win[0].getBoundingClientRect();
        const offsetX = e.clientX - rect.left;
        const offsetY = e.clientY - rect.top;

        const onMove = (ev) => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            let nextLeft = ev.clientX - offsetX;
            let nextTop = ev.clientY - offsetY;
            nextLeft = Math.max(0, Math.min(nextLeft, vw - 120));
            nextTop = Math.max(0, Math.min(nextTop, vh - 48));
            $win.css({ left: `${nextLeft}px`, top: `${nextTop}px` });
        };

        const onUp = (ev) => {
            header.removeEventListener('pointermove', onMove);
            header.removeEventListener('pointerup', onUp);
            header.removeEventListener('pointercancel', onUp);
            try { header.releasePointerCapture(ev.pointerId); } catch (_) { /* ignore */ }

            const finalRect = $win[0].getBoundingClientRect();
            const ws = getSettings().windowState;
            ws.left = Math.round(finalRect.left);
            ws.top = Math.round(finalRect.top);
            saveSettings();
        };

        header.addEventListener('pointermove', onMove);
        header.addEventListener('pointerup', onUp);
        header.addEventListener('pointercancel', onUp);
    });

    // Resizing via bottom-right handle
    resizeHandle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        resizeHandle.setPointerCapture(e.pointerId);

        const rect = $win[0].getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const startW = rect.width;
        const startH = rect.height;

        const onMove = (ev) => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const maxW = Math.max(480, vw - rect.left - 8);
            const maxH = Math.max(400, vh - rect.top - 8);
            const nextW = Math.min(Math.max(480, startW + (ev.clientX - startX)), maxW);
            const nextH = Math.min(Math.max(400, startH + (ev.clientY - startY)), maxH);
            $win.css({ width: `${Math.round(nextW)}px`, height: `${Math.round(nextH)}px` });
        };

        const onUp = (ev) => {
            resizeHandle.removeEventListener('pointermove', onMove);
            resizeHandle.removeEventListener('pointerup', onUp);
            resizeHandle.removeEventListener('pointercancel', onUp);
            try { resizeHandle.releasePointerCapture(ev.pointerId); } catch (_) { /* ignore */ }

            const finalRect = $win[0].getBoundingClientRect();
            const ws = getSettings().windowState;
            ws.width = Math.round(finalRect.width);
            ws.height = Math.round(finalRect.height);
            saveSettings();
        };

        resizeHandle.addEventListener('pointermove', onMove);
        resizeHandle.addEventListener('pointerup', onUp);
        resizeHandle.addEventListener('pointercancel', onUp);
    });
}

function createFloatingWindow() {
    if ($('#igh-floating-window').length) return;

    const html = `
        <div id="igh-floating-window" role="dialog" aria-label="Image Gen Helper">
            <div class="igh-header">
                <div class="igh-header-title">
                    <i class="fa-solid fa-wand-magic-sparkles"></i>
                    <span>Image Gen Helper</span>
                </div>
                <div class="igh-header-actions">
                    <button type="button" class="igh-icon-btn" id="igh_close_btn" title="Close">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>

            <div class="igh-tabs" role="tablist">
                <button type="button" class="igh-tab-btn" data-tab="profiles" role="tab">
                    <i class="fa-solid fa-folder-open"></i> Profiles
                </button>
                <button type="button" class="igh-tab-btn" data-tab="customize" role="tab">
                    <i class="fa-solid fa-sliders"></i> Customize
                </button>
                <button type="button" class="igh-tab-btn" data-tab="settings" role="tab">
                    <i class="fa-solid fa-gear"></i> Settings
                </button>
            </div>

            <div class="igh-body">
                <div id="igh-pane-profiles" class="igh-tab-pane"></div>
                <div id="igh-pane-customize" class="igh-tab-pane"></div>
                <div id="igh-pane-settings" class="igh-tab-pane"></div>
            </div>

            <div class="igh-footer">
                <div class="igh-target-char" id="igh_target_char_display"></div>
                <div class="igh-footer-buttons">
                    <button type="button" class="igh-btn igh-btn-danger" id="igh_remove_from_char_btn">
                        <i class="fa-solid fa-eraser"></i> Remove from Character
                    </button>
                    <button type="button" class="igh-btn igh-btn-success" id="igh_add_to_char_btn">
                        <i class="fa-solid fa-plus"></i> Add to Character
                    </button>
                </div>
            </div>

            <div class="igh-resize-handle" title="Drag to resize"></div>
        </div>
    `;

    $('body').append(html);
    const $win = $('#igh-floating-window');

    applyInitialWindowGeometry($win);
    setupDragAndResize($win);

    // Close button
    $win.find('#igh_close_btn').on('click', closeFloatingWindow);

    // Tab switching
    $win.find('.igh-tab-btn').on('click', function () {
        const tab = $(this).data('tab');
        switchTab(tab);
    });

    // Footer buttons
    $win.find('#igh_add_to_char_btn').on('click', handleAddToCharacter);
    $win.find('#igh_remove_from_char_btn').on('click', handleRemoveFromCharacter);

    windowInitialized = true;
}

function openFloatingWindow() {
    if (!windowInitialized) {
        createFloatingWindow();
    }
    const $win = $('#igh-floating-window');
    applyInitialWindowGeometry($win);
    $win.addClass('igh-visible');
    switchTab(currentTab);
    updateFooterTargetDisplay();
}

function closeFloatingWindow() {
    $('#igh-floating-window').removeClass('igh-visible');
    inlinePromptMode = null;
    pendingDeleteProfileId = null;
}

function switchTab(tab) {
    currentTab = tab;
    const $win = $('#igh-floating-window');
    $win.find('.igh-tab-btn').removeClass('active');
    $win.find(`.igh-tab-btn[data-tab="${tab}"]`).addClass('active');
    $win.find('.igh-tab-pane').removeClass('active');
    $win.find(`#igh-pane-${tab}`).addClass('active');

    renderCurrentTab();
}

function renderCurrentTab() {
    if (currentTab === 'profiles') renderProfilesTab();
    else if (currentTab === 'customize') renderCustomizeTab();
    else if (currentTab === 'settings') renderSettingsTab();
    updateFooterTargetDisplay();
}

function updateFooterTargetDisplay() {
    const $display = $('#igh_target_char_display');
    if (!$display.length) return;

    const target = getTargetCharacter();
    if (!target) {
        $display.html('<i class="fa-solid fa-user-slash"></i> <span>No character selected</span>');
        return;
    }

    const desc = readCharacterDescription(target);
    const hasBlock = hasImageGenBlock(desc);
    const badge = hasBlock
        ? '<span class="igh-badge igh-badge-active" title="Character currently has an Image Generation block">Active</span>'
        : '';

    $display.html(
        `<i class="fa-solid fa-user"></i> `
        + `<span>Target:</span> `
        + `<strong title="${escapeHtml(target.character.name)}">${escapeHtml(target.character.name)}</strong> `
        + badge,
    );
}

/* ============================================================
   Tab 1: Profiles
   ============================================================ */

function renderProfilesTab() {
    const s = getSettings();
    const activeProfile = getActiveProfile();
    const $pane = $('#igh-pane-profiles');

    const cardsHtml = s.profiles.length
        ? `<div class="igh-profiles-grid">${s.profiles.map(p => {
            const isActive = activeProfile && p.id === activeProfile.id;
            return `
                <div class="igh-profile-card ${isActive ? 'active' : ''}" data-profile-id="${escapeHtml(p.id)}">
                    <div class="igh-profile-card-head">
                        <span class="igh-profile-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
                        ${isActive ? '<span class="igh-badge igh-badge-active">Loaded</span>' : ''}
                    </div>
                    <div class="igh-profile-counts">
                        <span class="igh-badge">Rules: ${(p.rules || []).length}</span>
                        <span class="igh-badge">Hints: ${(p.hints || []).length}</span>
                        <span class="igh-badge">Suggestions: ${(p.suggestions || []).length}</span>
                    </div>
                    <div class="igh-profile-card-actions">
                        <button type="button" class="igh-btn igh-btn-sm ${isActive ? 'igh-btn-primary' : ''} igh-load-profile-btn" data-id="${escapeHtml(p.id)}">
                            <i class="fa-solid ${isActive ? 'fa-check' : 'fa-arrow-right-to-bracket'}"></i>
                            ${isActive ? 'Loaded' : 'Load'}
                        </button>
                        <button type="button" class="igh-btn igh-btn-sm igh-edit-profile-btn" data-id="${escapeHtml(p.id)}">
                            <i class="fa-solid fa-sliders"></i> Customize
                        </button>
                    </div>
                </div>
            `;
        }).join('')}</div>`
        : `<div class="igh-empty-state">No profiles saved yet. Click "New Profile" to create one.</div>`;

    const previewText = activeProfile ? buildImageGenBlock(activeProfile) : '';
    const previewHtml = activeProfile
        ? `
            <div class="igh-preview-card">
                <div class="igh-preview-header">
                    <span><i class="fa-solid fa-eye"></i> Loaded Profile Preview: ${escapeHtml(activeProfile.name)}</span>
                </div>
                <pre class="igh-preview-code">${previewText ? escapeHtml(previewText) : '(Empty — add rules, hints, or suggestions in the Customize tab)'}</pre>
            </div>
        `
        : '';

    $pane.html(`
        <div class="igh-toolbar">
            <p class="igh-section-subtitle">Select a profile to load it for customization or applying to a character.</p>
            <button type="button" class="igh-btn igh-btn-primary" id="igh_profiles_new_btn">
                <i class="fa-solid fa-plus"></i> New Profile
            </button>
        </div>
        ${cardsHtml}
        ${previewHtml}
    `);

    $pane.find('#igh_profiles_new_btn').on('click', () => {
        inlinePromptMode = 'new';
        switchTab('customize');
    });

    $pane.find('.igh-load-profile-btn').on('click', function () {
        const id = $(this).data('id');
        getSettings().activeProfileId = id;
        saveSettings();
        renderProfilesTab();
    });

    $pane.find('.igh-edit-profile-btn').on('click', function () {
        const id = $(this).data('id');
        getSettings().activeProfileId = id;
        saveSettings();
        switchTab('customize');
    });
}

/* ============================================================
   Tab 2: Customize (Easy & Advanced Modes)
   ============================================================ */

function renderCustomizeTab() {
    const s = getSettings();
    const profile = getActiveProfile();
    const mode = s.customizeMode === 'advanced' ? 'advanced' : 'easy';
    const $pane = $('#igh-pane-customize');

    // Inline prompt for New Profile or Rename Profile
    let inlinePromptHtml = '';
    if (inlinePromptMode === 'new') {
        inlinePromptHtml = `
            <div class="igh-inline-prompt">
                <input type="text" id="igh_profile_name_input" class="igh-input" placeholder="Enter new profile name..." autocomplete="off">
                <button type="button" class="igh-btn igh-btn-primary" id="igh_confirm_profile_name_btn">
                    <i class="fa-solid fa-check"></i> Create
                </button>
                <button type="button" class="igh-btn" id="igh_cancel_profile_name_btn">Cancel</button>
            </div>
        `;
    } else if (inlinePromptMode === 'rename' && profile) {
        inlinePromptHtml = `
            <div class="igh-inline-prompt">
                <input type="text" id="igh_profile_name_input" class="igh-input" value="${escapeHtml(profile.name)}" placeholder="Profile name..." autocomplete="off">
                <button type="button" class="igh-btn igh-btn-primary" id="igh_confirm_profile_name_btn">
                    <i class="fa-solid fa-check"></i> Save Name
                </button>
                <button type="button" class="igh-btn" id="igh_cancel_profile_name_btn">Cancel</button>
            </div>
        `;
    }

    const isConfirmingDelete = profile && pendingDeleteProfileId === profile.id;

    const topBarHtml = `
        <div class="igh-customize-bar">
            <div class="igh-customize-profile-controls">
                <span class="igh-active-profile-label">
                    <i class="fa-solid fa-layer-group"></i>
                    ${profile ? escapeHtml(profile.name) : 'No Profile Loaded'}
                </span>
                <button type="button" class="igh-btn igh-btn-sm igh-btn-primary" id="igh_cust_new_profile_btn" title="Create a new profile">
                    <i class="fa-solid fa-plus"></i> New Profile
                </button>
                ${profile ? `
                    <button type="button" class="igh-btn igh-btn-sm" id="igh_cust_rename_profile_btn" title="Edit profile name">
                        <i class="fa-solid fa-pen"></i> Rename
                    </button>
                    <button type="button" class="igh-btn igh-btn-sm igh-btn-danger" id="igh_cust_delete_profile_btn" title="Delete this profile">
                        <i class="fa-solid fa-trash"></i> ${isConfirmingDelete ? 'Confirm Delete?' : 'Delete'}
                    </button>
                ` : ''}
            </div>

            <div class="igh-mode-switch" role="group" aria-label="Customize mode">
                <button type="button" class="igh-mode-btn ${mode === 'easy' ? 'active' : ''}" data-mode="easy">
                    Easy
                </button>
                <button type="button" class="igh-mode-btn ${mode === 'advanced' ? 'active' : ''}" data-mode="advanced">
                    Advanced
                </button>
            </div>
        </div>
        ${inlinePromptHtml}
    `;

    let bodyHtml = '';
    if (!profile) {
        bodyHtml = `<div class="igh-empty-state">No profile loaded. Click <strong>New Profile</strong> above to create one.</div>`;
    } else if (mode === 'easy') {
        bodyHtml = renderEasyModeSections(profile);
    } else {
        bodyHtml = renderAdvancedModeSections(profile);
    }

    const previewText = profile ? buildImageGenBlock(profile) : '';
    const previewHtml = profile
        ? `
            <div class="igh-preview-card">
                <div class="igh-preview-header">
                    <span><i class="fa-solid fa-code"></i> Character Description Output Preview</span>
                </div>
                <pre class="igh-preview-code" id="igh_customize_preview">${previewText ? escapeHtml(previewText) : '(Nothing selected yet)'}</pre>
            </div>
        `
        : '';

    $pane.html(`${topBarHtml}${bodyHtml}${previewHtml}`);

    bindCustomizeEvents($pane, profile);
}

function renderEasyModeSections(profile) {
    const lib = getSettings().library;

    return SECTIONS.map(sec => {
        const libItems = lib[sec.key] || [];
        const profItems = profile[sec.key] || [];

        const rows = [];

        // 1. Active profile items first, in their exact output order (draggable)
        for (const profItem of profItems) {
            const hasLibSource = Boolean(profItem.sourceId && libItems.some(l => l.id === profItem.sourceId));
            const resolved = resolveProfileItem(sec.key, profItem);
            const isCustomized = hasLibSource && profItem.customized;

            if (hasLibSource) {
                rows.push(`
                    <div class="igh-easy-item selected igh-sortable-row" data-section="${sec.key}" data-item-id="${escapeHtml(profItem.id)}">
                        <span class="igh-drag-handle" title="Drag to reorder"><i class="fa-solid fa-grip-vertical"></i></span>
                        <input type="checkbox" class="igh-easy-toggle" data-section="${sec.key}" data-lib-id="${escapeHtml(profItem.sourceId)}" data-item-id="${escapeHtml(profItem.id)}" checked>
                        <div class="igh-easy-item-content">
                            <div class="igh-item-trigger-line">
                                <span>${escapeHtml(resolved.trigger || '(No trigger)')}</span>
                                ${isCustomized ? '<span class="igh-badge igh-badge-custom" title="Edited in Advanced mode for this profile">Customized</span>' : ''}
                            </div>
                            <div class="igh-item-action-preview">${escapeHtml(resolved.action || '(No action)')}</div>
                        </div>
                    </div>
                `);
            } else {
                rows.push(`
                    <div class="igh-easy-item selected igh-sortable-row" data-section="${sec.key}" data-item-id="${escapeHtml(profItem.id)}">
                        <span class="igh-drag-handle" title="Drag to reorder"><i class="fa-solid fa-grip-vertical"></i></span>
                        <div class="igh-easy-item-content">
                            <div class="igh-item-trigger-line">
                                <span>${escapeHtml(resolved.trigger || '(No trigger)')}</span>
                                <span class="igh-badge igh-badge-custom">Profile Custom</span>
                            </div>
                            <div class="igh-item-action-preview">${escapeHtml(resolved.action || '(No action)')}</div>
                        </div>
                        <button type="button" class="igh-icon-btn igh-danger igh-remove-prof-item-btn" data-section="${sec.key}" data-item-id="${escapeHtml(profItem.id)}" title="Remove from profile">
                            <i class="fa-solid fa-trash"></i>
                        </button>
                    </div>
                `);
            }
        }

        // 2. Unselected library items below
        const unselectedLibItems = libItems.filter(
            li => !profItems.some(pi => pi.sourceId === li.id),
        );

        if (profItems.length > 0 && unselectedLibItems.length > 0) {
            rows.push(`<div class="igh-easy-divider">Available from Settings</div>`);
        }

        for (const libItem of unselectedLibItems) {
            rows.push(`
                <label class="igh-easy-item">
                    <input type="checkbox" class="igh-easy-toggle" data-section="${sec.key}" data-lib-id="${escapeHtml(libItem.id)}">
                    <div class="igh-easy-item-content">
                        <div class="igh-item-trigger-line">
                            <span>${escapeHtml(libItem.trigger || '(No trigger)')}</span>
                        </div>
                        <div class="igh-item-action-preview">${escapeHtml(libItem.action || '(No action)')}</div>
                    </div>
                </label>
            `);
        }

        const contentHtml = rows.length
            ? rows.join('')
            : `<div class="igh-empty-state">No ${sec.label.toLowerCase()} defined yet. Add some in the <a href="#" class="igh-goto-settings-link">Settings</a> tab.</div>`;

        return `
            <div class="igh-section-block">
                <div class="igh-section-header">
                    <div class="igh-section-title">
                        <i class="fa-solid ${sec.icon}"></i>
                        <span>${sec.label}</span>
                        <span class="igh-badge">${profItems.length}</span>
                    </div>
                </div>
                <div class="igh-section-body">
                    ${contentHtml}
                </div>
            </div>
        `;
    }).join('');
}

function renderAdvancedModeSections(profile) {
    const lib = getSettings().library;

    return SECTIONS.map(sec => {
        const libItems = lib[sec.key] || [];
        const profItems = profile[sec.key] || [];

        const libOptionsHtml = libItems.length
            ? libItems.map(li => {
                const label = li.trigger ? `${li.trigger}: ${li.action}` : li.action;
                const truncated = label.length > 52 ? `${label.slice(0, 52)}...` : label;
                return `<option value="${escapeHtml(li.id)}">${escapeHtml(truncated)}</option>`;
            }).join('')
            : '<option value="">-- No saved items in Settings --</option>';

        const rowsHtml = profItems.length
            ? `
                <div class="igh-col-labels igh-col-labels-sortable">
                    <span></span>
                    <span>Trigger</span>
                    <span>Action (Prompt / LoRA)</span>
                    <span></span>
                </div>
                ${profItems.map(item => {
                    const { trigger, action } = resolveProfileItem(sec.key, item);
                    const hasLibSource = Boolean(item.sourceId && libItems.some(l => l.id === item.sourceId));
                    const canReset = hasLibSource && item.customized;
                    return `
                        <div class="igh-edit-row igh-sortable-row" data-section="${sec.key}" data-item-id="${escapeHtml(item.id)}">
                            <span class="igh-drag-handle" title="Drag to reorder"><i class="fa-solid fa-grip-vertical"></i></span>
                            <input type="text" class="igh-input igh-adv-trigger" value="${escapeHtml(trigger)}" placeholder="${escapeHtml(sec.triggerPlaceholder)}">
                            <input type="text" class="igh-input igh-input-mono igh-adv-action" value="${escapeHtml(action)}" placeholder="<lora:...> keyword">
                            <div class="igh-edit-row-actions">
                                ${canReset ? `
                                    <button type="button" class="igh-icon-btn igh-adv-reset-btn" data-section="${sec.key}" data-item-id="${escapeHtml(item.id)}" title="Reset to Settings default">
                                        <i class="fa-solid fa-rotate-left"></i>
                                    </button>
                                ` : ''}
                                <button type="button" class="igh-icon-btn igh-danger igh-remove-prof-item-btn" data-section="${sec.key}" data-item-id="${escapeHtml(item.id)}" title="Remove from profile">
                                    <i class="fa-solid fa-trash"></i>
                                </button>
                            </div>
                        </div>
                    `;
                }).join('')}
            `
            : `<div class="igh-empty-state">No ${sec.label.toLowerCase()} in this profile yet. Add from Settings or create a custom entry.</div>`;

        return `
            <div class="igh-section-block">
                <div class="igh-section-header">
                    <div class="igh-section-title">
                        <i class="fa-solid ${sec.icon}"></i>
                        <span>${sec.label}</span>
                        <span class="igh-badge">${profItems.length}</span>
                    </div>
                    <div class="igh-add-bar">
                        <select class="igh-select igh-adv-lib-select" data-section="${sec.key}" ${libItems.length ? '' : 'disabled'}>
                            ${libOptionsHtml}
                        </select>
                        <button type="button" class="igh-btn igh-btn-sm igh-adv-add-from-lib-btn" data-section="${sec.key}" ${libItems.length ? '' : 'disabled'}>
                            <i class="fa-solid fa-plus"></i> Add Selected
                        </button>
                        <button type="button" class="igh-btn igh-btn-sm igh-btn-primary igh-adv-add-custom-btn" data-section="${sec.key}">
                            <i class="fa-solid fa-pen-to-square"></i> Add Custom
                        </button>
                    </div>
                </div>
                <div class="igh-section-body">
                    ${rowsHtml}
                </div>
            </div>
        `;
    }).join('');
}

function bindCustomizeEvents($pane, profile) {
    // Mode switch
    $pane.find('.igh-mode-btn').on('click', function () {
        const nextMode = $(this).data('mode');
        getSettings().customizeMode = nextMode;
        saveSettings();
        renderCustomizeTab();
    });

    // New Profile button
    $pane.find('#igh_cust_new_profile_btn').on('click', () => {
        pendingDeleteProfileId = null;
        inlinePromptMode = 'new';
        renderCustomizeTab();
        $pane.find('#igh_profile_name_input').trigger('focus');
    });

    // Rename Profile button
    $pane.find('#igh_cust_rename_profile_btn').on('click', () => {
        pendingDeleteProfileId = null;
        inlinePromptMode = 'rename';
        renderCustomizeTab();
        const $inp = $pane.find('#igh_profile_name_input');
        $inp.trigger('focus').trigger('select');
    });

    // Delete Profile button (2-click confirm)
    $pane.find('#igh_cust_delete_profile_btn').on('click', () => {
        if (!profile) return;
        if (pendingDeleteProfileId !== profile.id) {
            pendingDeleteProfileId = profile.id;
            renderCustomizeTab();
            return;
        }
        const s = getSettings();
        s.profiles = s.profiles.filter(p => p.id !== profile.id);
        s.activeProfileId = s.profiles.length ? s.profiles[0].id : null;
        pendingDeleteProfileId = null;
        inlinePromptMode = null;
        saveSettings();
        toastr.info(`Deleted profile "${profile.name}".`, 'Image Gen Helper');
        renderCustomizeTab();
    });

    // Inline prompt confirm / cancel
    const submitProfileName = () => {
        const raw = String($pane.find('#igh_profile_name_input').val() ?? '').trim();
        if (!raw) {
            toastr.warning('Please enter a profile name.', 'Image Gen Helper');
            return;
        }
        const s = getSettings();
        if (inlinePromptMode === 'new') {
            const newProfile = {
                id: generateId('prof'),
                name: raw,
                rules: [],
                hints: [],
                suggestions: [],
            };
            s.profiles.push(newProfile);
            s.activeProfileId = newProfile.id;
            toastr.success(`Created profile "${raw}".`, 'Image Gen Helper');
        } else if (inlinePromptMode === 'rename' && profile) {
            profile.name = raw;
            toastr.success(`Renamed profile to "${raw}".`, 'Image Gen Helper');
        }
        inlinePromptMode = null;
        saveSettings();
        renderCustomizeTab();
    };

    $pane.find('#igh_confirm_profile_name_btn').on('click', submitProfileName);
    $pane.find('#igh_cancel_profile_name_btn').on('click', () => {
        inlinePromptMode = null;
        renderCustomizeTab();
    });
    $pane.find('#igh_profile_name_input').on('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            submitProfileName();
        } else if (e.key === 'Escape') {
            inlinePromptMode = null;
            renderCustomizeTab();
        }
    });

    if (inlinePromptMode) {
        $pane.find('#igh_profile_name_input').trigger('focus');
    }

    // Quick jump to Settings
    $pane.find('.igh-goto-settings-link').on('click', (e) => {
        e.preventDefault();
        switchTab('settings');
    });

    if (!profile) return;

    // Easy mode toggles
    $pane.find('.igh-easy-toggle').on('change', function () {
        const secKey = $(this).data('section');
        const libId = $(this).data('lib-id');
        const itemId = $(this).data('item-id');
        const checked = $(this).prop('checked');
        const libItem = getSettings().library[secKey].find(l => l.id === libId);

        if (checked && libItem) {
            if (!profile[secKey].some(pi => pi.sourceId === libId)) {
                profile[secKey].push({
                    id: generateId('pi'),
                    sourceId: libItem.id,
                    trigger: libItem.trigger,
                    action: libItem.action,
                    customized: false,
                });
            }
        } else if (itemId) {
            profile[secKey] = profile[secKey].filter(pi => pi.id !== itemId);
        } else {
            profile[secKey] = profile[secKey].filter(pi => pi.sourceId !== libId);
        }

        saveSettings();
        renderCustomizeTab();
    });

    // Remove item from profile (both Easy custom items and Advanced items)
    $pane.find('.igh-remove-prof-item-btn').on('click', function () {
        const secKey = $(this).data('section');
        const itemId = $(this).data('item-id');
        profile[secKey] = profile[secKey].filter(pi => pi.id !== itemId);
        saveSettings();
        renderCustomizeTab();
    });

    // Advanced mode: Add from library
    $pane.find('.igh-adv-add-from-lib-btn').on('click', function () {
        const secKey = $(this).data('section');
        const libId = $pane.find(`.igh-adv-lib-select[data-section="${secKey}"]`).val();
        const libItem = getSettings().library[secKey].find(l => l.id === libId);
        if (!libItem) return;

        profile[secKey].push({
            id: generateId('pi'),
            sourceId: libItem.id,
            trigger: libItem.trigger,
            action: libItem.action,
            customized: false,
        });
        saveSettings();
        renderCustomizeTab();
    });

    // Advanced mode: Add blank custom item
    $pane.find('.igh-adv-add-custom-btn').on('click', function () {
        const secKey = $(this).data('section');
        profile[secKey].push({
            id: generateId('pi'),
            sourceId: null,
            trigger: '',
            action: '',
            customized: true,
        });
        saveSettings();
        renderCustomizeTab();
    });

    // Advanced mode: Edit trigger / action (profile-specific only!)
    $pane.find('.igh-adv-trigger, .igh-adv-action').on('input', function () {
        const $row = $(this).closest('.igh-edit-row');
        const secKey = $row.data('section');
        const itemId = $row.data('item-id');
        const item = profile[secKey].find(pi => pi.id === itemId);
        if (!item) return;

        item.trigger = String($row.find('.igh-adv-trigger').val() ?? '');
        item.action = String($row.find('.igh-adv-action').val() ?? '');
        item.customized = true;
        saveSettings();

        // Update live preview without re-rendering inputs (preserves cursor focus)
        const preview = buildImageGenBlock(profile);
        $pane.find('#igh_customize_preview').text(preview || '(Nothing selected yet)');
    });

    // Advanced mode: Reset customized item back to Settings library default
    $pane.find('.igh-adv-reset-btn').on('click', function () {
        const secKey = $(this).data('section');
        const itemId = $(this).data('item-id');
        const item = profile[secKey].find(pi => pi.id === itemId);
        if (!item || !item.sourceId) return;

        const libItem = getSettings().library[secKey].find(l => l.id === item.sourceId);
        if (libItem) {
            item.trigger = libItem.trigger;
            item.action = libItem.action;
            item.customized = false;
            saveSettings();
            renderCustomizeTab();
        }
    });

    // Drag-and-drop reordering within each section (Easy & Advanced modes)
    bindDragReorder($pane, profile);
}

function bindDragReorder($pane, profile) {
    let dragState = null; // { section, itemId, rowEl }

    const clearIndicators = () => {
        $pane.find('.igh-sortable-row').removeClass('igh-drag-over-top igh-drag-over-bottom');
    };

    // Only arm draggable when grabbing the drag handle so text inputs remain selectable
    $pane.find('.igh-drag-handle').on('mousedown', function () {
        const row = this.closest('.igh-sortable-row');
        if (row) row.draggable = true;
    });

    $pane.find('.igh-drag-handle').on('mouseup', function () {
        const row = this.closest('.igh-sortable-row');
        if (row) row.draggable = false;
    });

    $pane.find('.igh-sortable-row').each(function () {
        const row = this;

        row.addEventListener('dragstart', (e) => {
            const section = row.dataset.section;
            const itemId = row.dataset.itemId;
            if (!section || !itemId) return;

            dragState = { section, itemId, rowEl: row };
            row.classList.add('igh-dragging');
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', itemId);
            }
        });

        row.addEventListener('dragover', (e) => {
            if (!dragState) return;
            if (row.dataset.section !== dragState.section) return;
            if (row.dataset.itemId === dragState.itemId) return;

            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

            const rect = row.getBoundingClientRect();
            const isBottomHalf = e.clientY > rect.top + rect.height / 2;

            clearIndicators();
            row.classList.add(isBottomHalf ? 'igh-drag-over-bottom' : 'igh-drag-over-top');
        });

        row.addEventListener('dragleave', (e) => {
            if (!row.contains(e.relatedTarget)) {
                row.classList.remove('igh-drag-over-top', 'igh-drag-over-bottom');
            }
        });

        row.addEventListener('drop', (e) => {
            if (!dragState) return;
            const targetSection = row.dataset.section;
            const targetId = row.dataset.itemId;
            if (targetSection !== dragState.section || targetId === dragState.itemId) return;

            e.preventDefault();
            const rect = row.getBoundingClientRect();
            const insertAfter = e.clientY > rect.top + rect.height / 2;

            const list = profile[targetSection];
            if (!Array.isArray(list)) return;

            const fromIndex = list.findIndex(item => item.id === dragState.itemId);
            const targetIndex = list.findIndex(item => item.id === targetId);
            if (fromIndex === -1 || targetIndex === -1) return;

            const [moved] = list.splice(fromIndex, 1);
            let insertIndex = targetIndex + (insertAfter ? 1 : 0);
            if (fromIndex < targetIndex) insertIndex -= 1;
            list.splice(insertIndex, 0, moved);

            dragState = null;
            clearIndicators();
            saveSettings();
            renderCustomizeTab();
        });

        row.addEventListener('dragend', () => {
            row.draggable = false;
            row.classList.remove('igh-dragging');
            clearIndicators();
            dragState = null;
        });
    });
}

/* ============================================================
   Tab 3: Settings (Rules, Hints, Suggestions Library)
   ============================================================ */

function renderSettingsTab() {
    const lib = getSettings().library;
    const $pane = $('#igh-pane-settings');

    const sectionsHtml = SECTIONS.map(sec => {
        const items = lib[sec.key] || [];
        const rowsHtml = items.length
            ? `
                <div class="igh-col-labels">
                    <span>Trigger</span>
                    <span>Action (Prompt / LoRA)</span>
                    <span></span>
                </div>
                ${items.map(item => `
                    <div class="igh-edit-row" data-section="${sec.key}" data-lib-id="${escapeHtml(item.id)}">
                        <input type="text" class="igh-input igh-lib-trigger" value="${escapeHtml(item.trigger)}" placeholder="${escapeHtml(sec.triggerPlaceholder)}">
                        <input type="text" class="igh-input igh-input-mono igh-lib-action" value="${escapeHtml(item.action)}" placeholder="<lora:...> keyword">
                        <div class="igh-edit-row-actions">
                            <button type="button" class="igh-icon-btn igh-danger igh-lib-delete-btn" data-section="${sec.key}" data-lib-id="${escapeHtml(item.id)}" title="Delete from library">
                                <i class="fa-solid fa-trash"></i>
                            </button>
                        </div>
                    </div>
                `).join('')}
            `
            : `<div class="igh-empty-state">No saved ${sec.label.toLowerCase()} yet. Add one below.</div>`;

        return `
            <div class="igh-section-block">
                <div class="igh-section-header">
                    <div class="igh-section-title">
                        <i class="fa-solid ${sec.icon}"></i>
                        <span>${sec.label}</span>
                        <span class="igh-badge">${items.length}</span>
                    </div>
                </div>
                <div class="igh-section-body">
                    ${rowsHtml}
                    <div class="igh-settings-add-row" data-section="${sec.key}">
                        <input type="text" class="igh-input igh-new-lib-trigger" placeholder="${escapeHtml(sec.triggerPlaceholder)}">
                        <input type="text" class="igh-input igh-input-mono igh-new-lib-action" placeholder='e.g. <lora:Krea/Sliders/Age_Slider: -1> teen'>
                        <button type="button" class="igh-btn igh-btn-primary igh-lib-add-btn" data-section="${sec.key}">
                            <i class="fa-solid fa-plus"></i> Add
                        </button>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    $pane.html(`
        <div class="igh-toolbar">
            <p class="igh-section-subtitle">
                Define your reusable Rules, Hints, and Suggestions with triggers and actions (keywords / LoRAs).
            </p>
            <div class="igh-add-bar">
                <button type="button" class="igh-btn igh-btn-sm" id="igh_export_btn" title="Export all settings and profiles as JSON">
                    <i class="fa-solid fa-file-export"></i> Export
                </button>
                <button type="button" class="igh-btn igh-btn-sm" id="igh_import_btn" title="Import settings and profiles from JSON">
                    <i class="fa-solid fa-file-import"></i> Import
                </button>
                <input type="file" id="igh_import_file" accept=".json" style="display: none;">
            </div>
        </div>
        ${sectionsHtml}
    `);

    bindSettingsEvents($pane);
}

function bindSettingsEvents($pane) {
    // Live-edit existing library items
    $pane.find('.igh-lib-trigger, .igh-lib-action').on('input', function () {
        const $row = $(this).closest('.igh-edit-row');
        const secKey = $row.data('section');
        const libId = $row.data('lib-id');
        const item = getSettings().library[secKey].find(l => l.id === libId);
        if (!item) return;

        item.trigger = String($row.find('.igh-lib-trigger').val() ?? '');
        item.action = String($row.find('.igh-lib-action').val() ?? '');
        saveSettings();
    });

    // Delete library item
    $pane.find('.igh-lib-delete-btn').on('click', function () {
        const secKey = $(this).data('section');
        const libId = $(this).data('lib-id');
        const s = getSettings();
        s.library[secKey] = s.library[secKey].filter(l => l.id !== libId);
        saveSettings();
        renderSettingsTab();
    });

    // Add new library item
    const addLibraryItem = (secKey) => {
        const $addRow = $pane.find(`.igh-settings-add-row[data-section="${secKey}"]`);
        const trigger = String($addRow.find('.igh-new-lib-trigger').val() ?? '').trim();
        const action = String($addRow.find('.igh-new-lib-action').val() ?? '').trim();

        if (!trigger && !action) {
            toastr.warning('Enter at least a trigger or an action.', 'Image Gen Helper');
            return;
        }

        getSettings().library[secKey].push({
            id: generateId(secKey.slice(0, 3)),
            trigger,
            action,
        });
        saveSettings();
        renderSettingsTab();
    };

    $pane.find('.igh-lib-add-btn').on('click', function () {
        addLibraryItem($(this).data('section'));
    });

    $pane.find('.igh-new-lib-trigger, .igh-new-lib-action').on('keydown', function (e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            const secKey = $(this).closest('.igh-settings-add-row').data('section');
            addLibraryItem(secKey);
        }
    });

    // Export JSON
    $pane.find('#igh_export_btn').on('click', () => {
        const s = getSettings();
        const payload = {
            library: s.library,
            profiles: s.profiles,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'image-gen-helper-backup.json';
        a.click();
        URL.revokeObjectURL(url);
    });

    // Import JSON
    $pane.find('#igh_import_btn').on('click', () => {
        $pane.find('#igh_import_file').trigger('click');
    });

    $pane.find('#igh_import_file').on('change', function (e) {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            try {
                const parsed = JSON.parse(String(ev.target?.result ?? ''));
                if (!parsed || (!parsed.library && !parsed.profiles)) {
                    throw new Error('Missing library or profiles');
                }
                const s = getSettings();
                if (parsed.library) {
                    for (const sec of SECTIONS) {
                        if (Array.isArray(parsed.library[sec.key])) {
                            s.library[sec.key] = parsed.library[sec.key];
                        }
                    }
                }
                if (Array.isArray(parsed.profiles)) {
                    s.profiles = parsed.profiles;
                    s.activeProfileId = s.profiles[0]?.id ?? null;
                }
                saveSettings();
                renderSettingsTab();
                toastr.success('Imported Image Gen Helper settings and profiles.', 'Image Gen Helper');
            } catch (err) {
                toastr.error(`Invalid JSON file: ${err.message}`, 'Image Gen Helper');
            }
        };
        reader.readAsText(file);
        $(this).val('');
    });
}

/* ============================================================
   Character Card Button Injection
   ============================================================ */

function injectCharacterCardButton() {
    if (document.getElementById('igh_char_card_btn')) return;

    const btnHtml = `
        <div id="igh_char_card_btn" class="menu_button menu_button_icon fa-solid fa-wand-magic-sparkles interactable" title="Image Gen Helper"></div>
    `;

    // Prefer inserting alongside the existing character card toolbar buttons
    const anchorSelectors = [
        '#character_world_button',
        '#export_button',
        '#duplicate_button',
        '#open_character_definition',
    ];

    let inserted = false;
    for (const sel of anchorSelectors) {
        const $anchor = $(sel);
        if ($anchor.length) {
            $anchor.after(btnHtml);
            inserted = true;
            break;
        }
    }

    // Fallback: insert inside the character form button bar or description header
    if (!inserted) {
        const fallbackContainers = [
            '.form_create_bottom_buttons_block',
            '#description_div .title_restorable',
            '#description_div',
        ];
        for (const sel of fallbackContainers) {
            const $container = $(sel);
            if ($container.length) {
                $container.append(btnHtml);
                inserted = true;
                break;
            }
        }
    }

    if (inserted) {
        $('#igh_char_card_btn').on('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openFloatingWindow();
        });
    }
}

function observeCharacterCardPanel() {
    injectCharacterCardButton();

    if (charCardObserver) return;
    const target = document.getElementById('right-nav-panel') || document.body;
    charCardObserver = new MutationObserver(() => {
        if (!document.getElementById('igh_char_card_btn')) {
            injectCharacterCardButton();
        }
    });
    charCardObserver.observe(target, { childList: true, subtree: true });
}

/* ============================================================
   Extension Initialization
   ============================================================ */

async function init() {
    getSettings();

    // Load extension settings drawer HTML
    try {
        const settingsHtml = await $.get(`${EXTENSION_FOLDER}/settings.html`);
        $('#extensions_settings').append(settingsHtml);
        $('#igh_open_window_btn').on('click', openFloatingWindow);
    } catch (err) {
        console.error(`[${EXTENSION_NAME}] Failed to load settings.html:`, err);
    }

    // Inject button into character card display
    observeCharacterCardPanel();

    // Keep footer target display synced when user switches chats or edits characters
    if (eventSource && event_types) {
        if (event_types.CHAT_CHANGED) {
            eventSource.on(event_types.CHAT_CHANGED, () => {
                injectCharacterCardButton();
                updateFooterTargetDisplay();
            });
        }
        if (event_types.CHARACTER_EDITED) {
            eventSource.on(event_types.CHARACTER_EDITED, () => {
                updateFooterTargetDisplay();
            });
        }
        if (event_types.APP_READY) {
            eventSource.on(event_types.APP_READY, () => {
                injectCharacterCardButton();
                updateFooterTargetDisplay();
            });
        }
    }

    // Also update footer when clicking on a character in the right panel
    $(document).on('click', '.character_select, #rm_button_selected_ch', () => {
        setTimeout(() => {
            injectCharacterCardButton();
            updateFooterTargetDisplay();
        }, 120);
    });
}

jQuery(async () => {
    await init();
});
