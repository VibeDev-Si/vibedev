import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { IconPluginPinwheelOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client';
import css from './PluginsPanelIcon.module.css';
/**
 * Render the plugin glyph at the size the sidebar asks for. VibeDev fork: while updates are available the glyph
 * carries a dot. The sidebar hides the glyph from assistive technology and names the row by its label, so the count is
 * said in the dot's title; the Plugins page states it in words.
 * @param props - the sidebar's icon share, the update count hook, and the dictionary.
 * @returns the icon element.
 */
export function PluginsPanelIcon({ size, useUpdates, t }) {
    const updates = useUpdates(count => count);
    const glyph = _jsx(IconPluginPinwheelOutlineRegular, { size: size });
    if (updates === 0)
        return glyph;
    return (_jsxs("span", { className: css.marked, "data-plugin-updates": updates, title: t('updatesAvailable', { count: String(updates) }), children: [glyph, _jsx("span", { className: css.dot })] }));
}
//# sourceMappingURL=PluginsPanelIcon.js.map