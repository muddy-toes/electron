/*
 * jQuery UI's select menus, named by their labels. A select menu hides its <select>
 * behind a <span role="combobox"> and points the select's label at it, but a label
 * names only a form field: the combobox had no name a screen reader could read.
 */

/** Makes each of `$selects` a select menu, named by the label for its <select> */
export function makeSelectMenus($selects) {
    $selects.each((i, select) => {
        const label = select.labels?.[0];
        $(select).selectmenu();
        if (!label) return;
        label.id ||= `${select.id}-label`;
        $(select).selectmenu('widget').attr('aria-labelledby', label.id);
    });
}
