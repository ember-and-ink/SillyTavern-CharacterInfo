// index.js
// SillyTavern Character Info — extension entry point.
//
// One job: show the card for the character you're currently talking to, fast,
// read-only, without leaving the chat. Character Management is the alternative
// and it's a bad one mid-roleplay — it loads the full editor, shows the
// description and the creator's notes in two different formats, and hides
// personality and scenario behind an extra click. A second browser tab is
// worse still: on an iPad, switching tabs can kill an in-flight generation.
//
// So this is deliberately the smallest thing that works: a slash command and a
// wand-menu button, both opening one overlay in the existing document, with
// each section rendered only when you actually open it.
//
// This module owns everything SillyTavern-shaped (context lookups, settings,
// command and menu registration). card.js is pure data, modal.js is pure DOM.

import { buildSections, buildSubtitle } from './card.js';
import { openInfoModal, closeInfoModal, isOpen } from './modal.js';
import {
    initImageCache,
    setImageCacheEnabled,
    cachedCount,
    onCacheChange,
    countCacheFiles,
    clearCache,
} from './image-cache.js';

const MODULE_NAME = '[Character Info]';
const EXT_KEY = 'CharacterInfo';
const BUTTON_ID = 'character_info_wand_button';
const SETTINGS_ID = 'sci-settings';

/**
 * Extension settings, initialised on first access.
 * `open` maps section id -> whether it's expanded. It's global rather than
 * per-character on purpose: the point is that the modal always opens the way
 * you left it, so the sections you never read stay out of the way on every card.
 */
function getSettings() {
    const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();
    if (!extensionSettings[EXT_KEY]) {
        extensionSettings[EXT_KEY] = {};
        saveSettingsDebounced?.();
    }
    const s = extensionSettings[EXT_KEY];
    if (typeof s.open !== 'object' || s.open === null) s.open = {};
    // Off by default: caching writes files to the server, which nobody should
    // get without asking for it.
    if (typeof s.cacheImages !== 'boolean') s.cacheImages = false;
    return s;
}

function rememberOpenState(id, open) {
    const s = getSettings();
    if (s.open[id] === open) return;
    s.open[id] = open;
    SillyTavern.getContext().saveSettingsDebounced?.();
}

/** Tag names attached to a character, in SillyTavern's own order. */
function getTagNames(context, avatar) {
    const ids = context.tagMap?.[avatar];
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const byId = new Map((context.tags ?? []).map(t => [t.id, t.name]));
    return ids.map(id => byId.get(id)).filter(Boolean);
}

/**
 * Resolve the character whose card we should show, or null with a toast
 * explaining why we can't.
 *
 * Group chats are out of scope: there's no single "the character you're
 * talking to", and a member picker is a different, bigger feature. If that's
 * ever wanted, this is the function to grow — everything downstream already
 * works off one character id.
 */
function resolveCharacter(context) {
    if (context.groupId) {
        toastr.info('Character Info works on single-character chats. Select a character to see its card.', 'Character Info');
        return null;
    }
    const chid = context.characterId;
    if (chid === undefined || chid === null || chid === '') {
        toastr.info('No character selected.', 'Character Info');
        return null;
    }
    const character = context.characters?.[chid];
    if (!character) {
        toastr.warning('Could not find the current character.', 'Character Info');
        return null;
    }
    return { chid, character };
}

/** Build the modal contents for the current character and show it. */
export async function showCharacterInfo() {
    // The overlay covers the wand button and the chat box, so this mostly
    // guards against a second invocation from a keybind or a quick reply
    // stacking a duplicate modal.
    if (isOpen()) {
        closeInfoModal();
        return;
    }

    const context = SillyTavern.getContext();
    const resolved = resolveCharacter(context);
    if (!resolved) return;
    const { chid } = resolved;

    // Cards in a large library are loaded shallow (metadata only). This fetches
    // the full card for exactly one character and is a no-op once it's loaded,
    // which is the normal case for whoever you're already chatting with.
    try {
        await context.unshallowCharacter?.(chid);
    } catch (e) {
        console.error(MODULE_NAME, 'failed to load the full card', e);
    }

    const freshContext = SillyTavern.getContext();
    const character = freshContext.characters?.[chid];
    if (!character) {
        toastr.warning('Could not find the current character.', 'Character Info');
        return;
    }

    const fields = freshContext.getCharacterCardFields({ chid });
    const sections = buildSections(fields);
    const subtitle = buildSubtitle({
        version: fields.version,
        creator: character.data?.creator,
        tags: getTagNames(freshContext, character.avatar),
    });

    openInfoModal({
        name: character.name || 'Unnamed character',
        avatarUrl: character.avatar ? freshContext.getThumbnailUrl('avatar', character.avatar) : '',
        subtitle,
        sections,
        openState: getSettings().open,
        onToggle: rememberOpenState,
    });
}

// ── Registration ─────────────────────────────────────────────────────────────

function addWandButton() {
    if (document.getElementById(BUTTON_ID)) return true;
    const container = document.getElementById('extensionsMenu');
    if (!container) return false;

    const button = document.createElement('div');
    button.id = BUTTON_ID;
    button.className = 'list-group-item flex-container flexGap5 interactable';
    button.tabIndex = 0;
    button.title = 'Show the current character\'s card — read-only';
    button.innerHTML = '<div class="fa-solid fa-id-card extensionsMenuExtensionButton"></div><span>Show Character Info</span>';
    button.addEventListener('click', showCharacterInfo);
    container.appendChild(button);
    return true;
}

// ── Settings panel ───────────────────────────────────────────────────────────

function countLabel(n) {
    if (n === null) return '';
    return n === 1 ? '1 image cached' : `${n.toLocaleString()} images cached`;
}

async function onClearCache(button) {
    if (button.dataset.busy === '1') return;
    const { callGenericPopup, POPUP_TYPE } = SillyTavern.getContext();
    let total;
    try {
        total = await countCacheFiles();
    } catch (e) {
        console.error(MODULE_NAME, 'could not read the image cache', e);
        toastr.error('Could not read the image cache.', 'Character Info');
        return;
    }
    if (total === 0) {
        toastr.info('The image cache is already empty.', 'Character Info');
        return;
    }
    const ok = await callGenericPopup(
        `Delete all ${total.toLocaleString()} cached images? They'll be downloaded again the next time they're shown.`,
        POPUP_TYPE.CONFIRM,
    );
    if (!ok) return;

    button.dataset.busy = '1';
    try {
        const { deleted, failed } = await clearCache();
        if (failed) {
            toastr.warning(`Deleted ${deleted.toLocaleString()} cached images; ${failed} could not be deleted (see the console).`, 'Character Info');
        } else {
            toastr.success(`Deleted ${deleted.toLocaleString()} cached images.`, 'Character Info');
        }
    } catch (e) {
        console.error(MODULE_NAME, 'clearing the image cache failed', e);
        toastr.error('Clearing the image cache failed.', 'Character Info');
    } finally {
        delete button.dataset.busy;
    }
}

function addSettingsPanel() {
    if (document.getElementById(SETTINGS_ID)) return true;
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return false;

    const panel = document.createElement('div');
    panel.id = SETTINGS_ID;
    panel.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Character Info</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="sci-cache-images">
                    <input type="checkbox" id="sci-cache-images">
                    <span>Cache card images</span>
                </label>
                <small class="sci-settings-hint">
                    Saves a card's images to your SillyTavern server as WebP the first time they're shown, and serves them from there afterwards. Follows your Forbid external media setting.
                </small>
                <div class="sci-settings-row">
                    <div id="sci-cache-clear" class="menu_button menu_button_icon" title="Delete every cached image">
                        <i class="fa-solid fa-trash-can"></i><span>Clear cache</span>
                    </div>
                    <span id="sci-cache-count" class="sci-settings-count"></span>
                </div>
            </div>
        </div>
    `;
    container.appendChild(panel);

    const checkbox = panel.querySelector('#sci-cache-images');
    checkbox.checked = getSettings().cacheImages;
    checkbox.addEventListener('change', () => {
        getSettings().cacheImages = checkbox.checked;
        SillyTavern.getContext().saveSettingsDebounced?.();
        setImageCacheEnabled(checkbox.checked);
    });

    const count = panel.querySelector('#sci-cache-count');
    count.textContent = countLabel(cachedCount());
    onCacheChange(n => { count.textContent = countLabel(n); });

    const clear = panel.querySelector('#sci-cache-clear');
    clear.addEventListener('click', () => onClearCache(clear));
    return true;
}

function registerSlashCommand() {
    const { SlashCommandParser, SlashCommand } = SillyTavern.getContext();
    if (!SlashCommandParser || !SlashCommand) {
        console.warn(MODULE_NAME, 'slash command API unavailable; skipping /info');
        return;
    }
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'info',
        aliases: ['charinfo', 'cardinfo'],
        callback: async () => {
            await showCharacterInfo();
            return '';
        },
        helpString: 'Open a read-only view of the current character\'s card: creator\'s notes, description, personality, scenario, greetings, and example dialogue. Run it again to close.',
    }));
}

function init() {
    registerSlashCommand();
    initImageCache({ enabled: () => getSettings().cacheImages });

    // The wand menu is rendered into the body after extensions load, so the
    // container usually isn't there yet on first try. Both calls are
    // idempotent; run both every time so neither waits on the other.
    const mount = () => {
        const button = addWandButton();
        const panel = addSettingsPanel();
        return button && panel;
    };
    if (!mount()) {
        const observer = new MutationObserver(() => {
            if (mount()) observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    // A card left open across a character switch would be showing the wrong
    // person's description, which is worse than showing nothing.
    const { eventSource, event_types } = SillyTavern.getContext();
    eventSource?.on(event_types.CHAT_CHANGED, closeInfoModal);
}

try {
    init();
} catch (e) {
    console.error(MODULE_NAME, 'failed to initialise', e);
}
