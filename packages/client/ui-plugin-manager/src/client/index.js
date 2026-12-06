import { installPluginReference } from "./plugin-reference.js";
import { PluginManagerPage } from "./PluginManagerPage.js";
import { createPluginHeaderRef } from "./header-scroll.js";
import { PluginRefreshToast } from "./PluginRefreshToast.js";
import { PluginsPanelIcon } from "./PluginsPanelIcon.js";
import { PluginsSettingsLink } from "./PluginsSettingsLink.js";
import { configLedgerSource } from "./config-ledger.js";
import { tabLedgerSource } from "./tab-ledger.js";
import { PluginManagerController } from "./manager-store.js";
import { en, ja, es, fr, de, ru, pt, zh } from "./locales.js";
import { createNavigationStore } from "./navigation-store.js";
/** Dictionary namespace owned by this plugin. */
export const NS = 'pluginManager';
/** The id shared by the sidebar entry and the main panel it opens. */
export const PANEL_ID = 'plugins';
/**
 * VibeDev fork: how long after the entry appears the first update check waits. The check reads the profile and asks
 * the registry about each registry plugin, so it stays out of the application's start.
 */
export const UPDATE_CHECK_DELAY_MS = 20_000;
/**
 * VibeDev fork: how long a check that could not finish waits before it is tried again. An application that starts at
 * sign-in often has no network yet when the first check runs.
 */
export const UPDATE_CHECK_RETRY_MS = 5 * 60_000;
/** VibeDev fork: how many update checks one entry starts at most, the first one included. */
export const UPDATE_CHECK_ATTEMPTS = 3;
/** Services required by the sidebar registration, the Remote methods, and access; the inventory says whether the Host manages a profile. */
export const inject = ['slots', 'locale', 'remote', 'remote.pluginManager', 'remote.pluginInventory', 'remote.pluginRegistryProbe', 'configForms', 'layout', 'remoteAccess', 'modules'];
/**
 * Contribute the Plugins entry to the sidebar with the management page it
 * opens, and keep it current on the Host's change events, while the current
 * Peer may list the installed bundles.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-plugin-manager: dictionaries');
    const t = ctx.locale.bind(NS);
    installPluginReference(ctx, t);
    const controller = new PluginManagerController(ctx);
    ctx.effect(() => () => { controller.dispose(); }, 'ui-plugin-manager: controller');
    ctx.provide('pluginChanges', { bundle: packageName => controller.observeChanges(packageName) });
    // The page is a global panel: it belongs to the profile, not to a Session,
    // and the sidebar's entry selects it. What is installed and switched on is
    // the page's own; a plugin's configuration arrives through the slots the
    // page declares here, so the page never names a configurable plugin.
    const configLedger = configLedgerSource(ctx);
    const face = controller.inject(configLedger, tabLedgerSource(ctx), text => ctx.locale.resolveText(text));
    ctx.remoteAccess.whenAccess('pluginManager/listBundles', function* () {
        // The Host says when what is installed, enabled, or composed changed — from
        // this page, the CLI, or another browser — and streams install output.
        // A page never rendered holds no snapshot to refresh.
        const refresh = () => {
            // A profile change can replace a bundle's files, and a restarted Host is read afresh.
            controller.details.reset();
            if (controller.getSnapshot().status !== 'idle')
                void controller.load();
        };
        // Host changes made while access was withdrawn reached no subscription below.
        refresh();
        yield ctx.remote.$on('plugin-manager/changed', refresh);
        yield ctx.remote.$on('plugin-manager/install-log', (chunk) => { controller.appendLog(chunk); });
        yield ctx.remote.$on('plugin-manager/install-state', (progress) => { controller.installProgress(progress); });
        yield ctx.remote.$on('plugin-manager/update-state', (progress) => { controller.updateProgress(progress); });
        yield ctx.on('connection/reset', refresh);
        yield ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay', id: 'plugin-manager.refresh-toast', locale: NS,
            inject: () => ({
                hooks: { pluginManager: face.hooks.pluginManager },
                dismissNotice: face.dismissNotice,
            }),
        }, PluginRefreshToast));
        yield ctx.slots.inject('main', function* () {
            const handle = createNavigationStore(), instance = handle.create();
            const store = { ...handle, create: () => instance };
            yield ctx.slots.register({
                name: 'main',
                key: PANEL_ID,
                locale: NS,
                store,
                inject: () => ({
                    ...face,
                    createHeaderRef: createPluginHeaderRef,
                    hooks: { ...face.hooks, clientSync: ctx.modules.entries.state },
                    retryClient: () => { void ctx.modules.entries.retry().catch((error) => { ctx.logger.error(error); }); },
                }),
                children: {
                    'plugins.add.actions': { kind: 'list', scope: 'root' },
                    'plugins.tab': { kind: 'list', scope: 'root' },
                    'plugins.item': { kind: 'list', scope: 'root' },
                    'plugins.bundle.activation': { kind: 'keyed', scope: 'root' },
                    'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
                    'plugins.row.config': { kind: 'keyed', scope: 'root' },
                    'plugins.detail.actions': { kind: 'list', scope: 'root' },
                    'plugins.detail.badge': { kind: 'list', scope: 'root' },
                    'plugins.detail.section': { kind: 'list', scope: 'root' },
                },
            }, PluginManagerPage);
            yield ctx.layout.panelInfo.subscribe(() => {
                if (ctx.layout.panelInfo.getSnapshot().activePanelId !== PANEL_ID)
                    instance.actions.setView({ kind: 'list' });
            });
            const openList = () => {
                ctx.layout.selectPanel(PANEL_ID);
                instance.actions.setTab('installed');
                instance.actions.setView({ kind: 'list' });
            };
            const disposeNavigation = ctx.reflect.provide('pluginNavigation', {
                openList,
                openBundle: (packageName) => {
                    ctx.layout.selectPanel(PANEL_ID);
                    instance.actions.setTab('installed');
                    instance.actions.setView({ kind: 'package', name: packageName });
                },
                openTab: (tab) => {
                    if (tab !== 'installed' && !ctx.slots.entries('plugins.tab').some(entry => entry.options.id === tab)) {
                        throw new Error(`The Plugins page has no tab ${JSON.stringify(tab)}`);
                    }
                    ctx.layout.selectPanel(PANEL_ID);
                    instance.actions.setTab(tab);
                    instance.actions.setView({ kind: 'list' });
                },
            });
            yield () => { void disposeNavigation(); };
            // Settings lists one entry that leads here.
            yield ctx.slots.inject('settings.section', () => ctx.slots.register({
                name: 'settings.section',
                id: PANEL_ID,
                order: 15,
                label: () => t('settingsEntry'),
                inject: () => ({ openPlugins: openList }),
            }, PluginsSettingsLink));
        });
        // VibeDev fork: the entry marks available updates, so someone who never opens the page still learns of one. One
        // check runs a while after the entry appears, and again a few times while it cannot finish; the page's own checks
        // keep the count current afterwards.
        const updates = controller.observeUpdates();
        let nextCheck;
        let stopped = false;
        const scheduleCheck = (attempt) => {
            nextCheck = setTimeout(() => {
                void controller.checkUpdatesInBackground().then((complete) => {
                    if (!complete && !stopped && attempt < UPDATE_CHECK_ATTEMPTS)
                        scheduleCheck(attempt + 1);
                });
            }, attempt === 1 ? UPDATE_CHECK_DELAY_MS : UPDATE_CHECK_RETRY_MS);
        };
        scheduleCheck(1);
        yield () => {
            stopped = true;
            clearTimeout(nextCheck);
        };
        yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 0,
            label: () => t('panel'),
            locale: NS,
            inject: () => ({ hooks: { updates } }),
        }, PluginsPanelIcon));
    });
}
//# sourceMappingURL=index.js.map