import { addCommand } from "./cmd_palette.mjs";
import { DEPTH_KEY, getDepth, getVisibleTabs, setDepth, state, toggleFold } from "./helpers.mjs";
import { addKeyListener, isHolding } from "./keyboard.mjs";

function isFoldable(tab) {
    return tab && tab.classList.contains("foldable");
}

function makeTabNotFoldable(tab) {
    if (!isFoldable(tab)) return;
    tab.classList.remove("foldable");
    tab.querySelector(".zen-vim-fold-btn")?.remove();
}

function promoteChildren(t) {
    const tab = t.closest("tab-group") ?? t;
    const depth = getDepth(tab);
    let nextTab = tab.nextElementSibling;
    while (nextTab && getDepth(nextTab) > depth) {
        setDepth(nextTab, getDepth(nextTab) - 1);
        nextTab = nextTab.nextElementSibling;
    }
    makeTabNotFoldable(tab);
}

function promoteTab(t, minDepth) {
    const tab = t.closest("tab-group") ?? t;
    const currentDepth = getDepth(tab);
    if (!currentDepth) return;
    let prevTab = tab.previousElementSibling;
    while (getDepth(prevTab) > minDepth) {
        prevTab = prevTab.previousElementSibling;
    }
    let idx = gBrowser.visibleTabs.indexOf(prevTab) + 1;
    setDepth(tab, minDepth);
    let nextTab = tab.nextElementSibling;
    gBrowser.moveTabTo(tab, { tabIndex: idx++ });
    while (nextTab && getDepth(nextTab) > currentDepth) {
        gBrowser.moveTabTo(nextTab, { tabIndex: idx++ });
        setDepth(nextTab, getDepth(nextTab) - currentDepth + minDepth);
        nextTab = nextTab.nextElementSibling;
    }
}

function oneLevelHigher(tab = gBrowser.selectedTab) {
    const currentDepth = getDepth(tab);
    promoteTab(tab, currentDepth - 1);
}

function updateTab(tab) {
    if (!tab) return;
    const nextTab = tab.nextElementSibling;
    if (nextTab && getDepth(nextTab) <= getDepth(tab)) {
        makeTabNotFoldable(tab);
    }
}

/** The element holding the tab's place in the tree: its split group, or the tab itself. */
function getTreeItem(tab) {
    return tab.closest("tab-group") ?? tab;
}

function isTreeItem(el) {
    return (gBrowser.isTab(el) && el.visible) || gBrowser.isTabGroup(el);
}

/** The item followed by all of its descendants. */
function getSubtree(item) {
    const subtree = [item];
    let next = item.nextElementSibling;
    while (next && getDepth(next) > getDepth(item)) {
        subtree.push(next);
        next = next.nextElementSibling;
    }
    return subtree;
}

function getDraggedTab(event) {
    const dt = event.dataTransfer;
    if (!dt.mozItemCount || dt.mozTypesAt(0)[0] !== TAB_DROP_TYPE) return null;
    return dt.mozGetDataAt(TAB_DROP_TYPE, 0);
}

// Matches --tree-step in userChrome.css, the indentation of one level.
function getTreeStep() {
    const style = getComputedStyle(document.documentElement);
    return parseFloat(style.getPropertyValue("--tree-step"));
}

/**
 * Finds the place in the tree a drag points at. The height of the pointer picks
 * the gap between two tabs, and dragging sideways picks the depth, within what
 * the gap allows: at most a child of the tab above, and never shallower than
 * the tab below, which would otherwise end up nested under the dragged tab.
 *
 * Returns null when the drop doesn't land among the tabs of the tree.
 */
function getTreeDrop(event, draggedTab) {
    const dragData = draggedTab?._dragData;
    if (!dragData || draggedTab.ownerDocument !== document) return null;
    // Zen pins the tabs dropped on these, whatever the drop element is.
    if (
        event.target.closest(
            ".zen-current-workspace-indicator, .zen-workspace-pinned-tabs-section, .zen-essentials-container",
        )
    ) {
        return null;
    }
    const { tabsContainer } = gZenWorkspaces.activeWorkspaceElement;
    const items = [...tabsContainer.children].filter(isTreeItem);
    let { dropElement, dropBefore } = dragData;
    // Folded tabs have no box, which throws off the drop element Zen finds, so
    // only rely on it when the pointer is not on a tab.
    const hovered = items.find((item) => item.contains(event.target));
    if (hovered) {
        const { tabDragAndDrop } = gBrowser.tabContainer;
        dropElement = hovered;
        dropBefore = tabDragAndDrop._dropsBefore(event, hovered.getBoundingClientRect());
    }
    const targetIndex = dropElement ? items.indexOf(getTreeItem(dropElement)) : -1;
    if (targetIndex === -1) return null;

    const subtrees = [];
    const moving = new Set();
    for (const tab of dragData.movingTabs) {
        const item = getTreeItem(tab);
        if (!isTreeItem(item) || item.isZenFolder) return null;
        if (moving.has(item)) continue;
        const subtree = getSubtree(item);
        subtrees.push(subtree);
        subtree.forEach((el) => moving.add(el));
    }

    const canBeNeighbour = (el) => !moving.has(el) && !el.classList.contains("folded-hidden");
    const gap = targetIndex + (dropBefore ? 0 : 1);
    const prev = items.slice(0, gap).findLast(canBeNeighbour);
    const next = items.slice(gap).find(canBeNeighbour);
    const levels = Math.round((event.screenX - dragData.screenX) / getTreeStep());
    const wanted = getDepth(draggedTab) + (RTL_UI ? -levels : levels);
    const maxDepth = prev ? getDepth(prev) + 1 : 0;
    const depth = Math.max(getDepth(next), Math.min(wanted, maxDepth));
    // Without a tab below, the drop goes after the last tab, even a folded one.
    const last = items.findLast((el) => !moving.has(el));
    return { subtrees, prev, next, last, depth };
}

function waitForTabRemoval(tab, timeout = 2000) {
    return new Promise((resolve) => {
        if (!tab.isConnected) return resolve();

        const observer = new MutationObserver(() => {
            if (!tab.isConnected) done();
        });
        const timer = setTimeout(done, timeout);

        function done() {
            observer.disconnect();
            clearTimeout(timer);
            resolve();
        }

        observer.observe(gBrowser.tabContainer, {
            childList: true,
            subtree: true,
        });
    });
}

export function setupTree() {
    const TAB_ID_KEY = "zen-vim-tab-id";
    const PARENT_KEY = "zen-vim-parent-tab";

    function getTabId(tab) {
        let id = SessionStore.getCustomTabValue(tab, TAB_ID_KEY);
        if (!id) {
            id = crypto.randomUUID();
            SessionStore.setCustomTabValue(tab, TAB_ID_KEY, id);
        }
        return id;
    }

    function restoreDepth(t) {
        const tab = t.closest("tab-group") ?? t;
        const depth = parseInt(SessionStore.getCustomTabValue(t, DEPTH_KEY)) || 0;
        setDepth(tab, depth);
        const prevTab = tab.previousElementSibling;
        if (prevTab && getDepth(prevTab) < depth) makeTabFoldable(prevTab);
    }

    function makeTabFoldable(t) {
        const tab = t.closest("tab-group") ?? t;
        if (isFoldable(tab)) return;
        tab.classList.add("foldable");
        const btn = document.createElement("div");
        btn.className = "zen-vim-fold-btn";
        btn.addEventListener("mousedown", (e) => e.stopPropagation());
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleFold(tab);
        });
        tab.querySelector(".tab-content").prepend(btn);
    }

    // The tab "New Tab Below" is being opened from, while that tab is opening.
    let adjacentTab = null;

    function onNewTabOpen(e) {
        const newTab = e.target;
        if (adjacentTab) {
            // Firefox already placed the tab and it has no opener. Match the
            // deeper neighbour so that the tab doesn't take over the children
            // that follow it.
            const depth = Math.max(getDepth(adjacentTab), getDepth(newTab.nextElementSibling));
            setDepth(newTab, depth);
            return;
        }
        const parent = newTab.openerTab;
        if (!parent || parent.pinned) return;
        const tabs = gBrowser.tabs.filter((t) => t !== newTab);
        let parentIdx = tabs.indexOf(parent);
        if (parent.closest("tab-group")) {
            const lastTab = parent.closest("tab-group").querySelector("tab:last-of-type");
            parentIdx = tabs.indexOf(lastTab);
        }
        gBrowser.moveTabTo(newTab, { tabIndex: parentIdx + 1 });
        const parentLevel = getDepth(parent);
        setDepth(newTab, parentLevel + 1);
        makeTabFoldable(parent);
    }

    function onTabMove(e) {
        const currIndex = e.detail.currentTabState.tabIndex;
        const prevIndex = e.detail.previousTabState.tabIndex;
        let parentIndex;
        if (currIndex <= prevIndex) parentIndex = prevIndex;
        else parentIndex = prevIndex - 1;
        if (parentIndex < 0) return;

        const prevParent = gBrowser.tabs[parentIndex];
        if (prevParent && prevParent.classList.contains("foldable")) {
            const nextEl = prevParent.nextElementSibling;
            if (!nextEl || getDepth(prevParent) >= getDepth(nextEl)) {
                makeTabNotFoldable(prevParent);
            }
        }
    }

    function onTabPinned(e) {
        // Pinned tabs are not part of the tree.
        const tab = e.target;
        delete tab.dataset.depthLevel;
        tab.style.removeProperty("--depth-level");
        SessionStore.deleteCustomTabValue(tab, DEPTH_KEY);
    }

    function onTabRestored(e) {
        const tab = e.target;
        restoreDepth(tab);
        SessionStore.deleteCustomTabValue(tab, PARENT_KEY);
        const id = SessionStore.getCustomTabValue(tab, TAB_ID_KEY);
        if (!id) return;
        SessionStore.getClosedTabDataForWindow(window)
            .filter((t) => t.state.extData?.[PARENT_KEY] === id)
            .sort((a, b) => a.pos - b.pos)
            .forEach((t) => SessionStore.undoCloseById(t.closedId));
    }

    async function onTabClose(e) {
        const tab = e.target.closest("tab-group") ?? e.target;
        const depthLevel = getDepth(tab);

        const prevTab = tab.previousElementSibling;

        if (isHolding("shift")) {
            const descendants = [];
            let nextTab = tab.nextElementSibling;
            while (nextTab && getDepth(nextTab) > depthLevel) {
                descendants.push(nextTab);
                nextTab = nextTab.nextElementSibling;
            }
            if (descendants.length) {
                const id = getTabId(tab);
                for (const child of descendants.reverse()) {
                    gZenUIManager.shakeElement(child);
                    SessionStore.setCustomTabValue(child, PARENT_KEY, id);
                    gBrowser.removeTab(child, { animate: true });
                }
            }
        } else {
            promoteChildren(tab);
        }
        await waitForTabRemoval(tab);
        updateTab(prevTab);
    }

    function updateFoldable(container) {
        for (const item of [...container.children].filter(isTreeItem)) {
            if (getDepth(item.nextElementSibling) > getDepth(item)) makeTabFoldable(item);
            else makeTabNotFoldable(item);
        }
    }

    function showTreeDrop({ prev, next, depth }) {
        const neighbour = prev ?? next;
        if (!neighbour) return;
        const separation = 4;
        const indent = depth * getTreeStep();
        const rect = neighbour.getBoundingClientRect();
        dragAndDrop._placeDropIndicator({
            left: rect.left + separation / 2 + (RTL_UI ? 0 : indent),
            width: rect.width - separation - indent,
            top: prev ? rect.bottom : rect.top,
        });
    }

    const dragAndDrop = gBrowser.tabContainer.tabDragAndDrop;
    // The dragged tabs with the tabs nested under them when the drag started.
    let draggedSubtrees = [];

    const origDragStart = dragAndDrop.handle_dragstart;
    dragAndDrop.handle_dragstart = function (event) {
        origDragStart.call(this, event);
        const movingTabs = getDraggedTab(event)?._dragData?.movingTabs ?? [];
        draggedSubtrees = movingTabs.map((tab) => getSubtree(getTreeItem(tab)));
    };

    const origDragOver = dragAndDrop.handle_dragover;
    dragAndDrop.handle_dragover = function (event) {
        origDragOver.call(this, event);
        if (this._splitDropReady || this.getDropEffectForTabDrag(event) !== "move") return;
        const drop = getTreeDrop(event, getDraggedTab(event));
        if (drop) showTreeDrop(drop);
    };

    const origDrop = dragAndDrop.handle_drop;
    dragAndDrop.handle_drop = function (event) {
        const draggedTab = getDraggedTab(event);
        const isTreeMove = !this._splitDropReady && event.dataTransfer.dropEffect !== "copy";
        const drop = isTreeMove && getTreeDrop(event, draggedTab);
        if (!drop) return origDrop.call(this, event);

        const { subtrees, prev, next, last, depth } = drop;
        const dragData = draggedTab._dragData;
        dragData.movingTabs = subtrees.flat().map((item) => item.labelElement ?? item);
        if (next ?? last) {
            dragData.dropElement = next ?? last;
            dragData.dropBefore = !!next;
        }
        origDrop.call(this, event);

        for (const subtree of subtrees) {
            const levels = depth - getDepth(subtree[0]);
            for (const item of subtree) setDepth(item, getDepth(item) + levels);
        }
        if (prev?.classList.contains("folded") && depth > getDepth(prev)) toggleFold(prev);
        updateFoldable(gZenWorkspaces.activeWorkspaceElement.tabsContainer);
    };

    const origDragEnd = dragAndDrop.handle_dragend;
    dragAndDrop.handle_dragend = function (event) {
        origDragEnd.call(this, event);
        // A tab that got pinned or split elsewhere leaves its nested tabs behind.
        for (const [tab, ...descendants] of draggedSubtrees) {
            const item = getTreeItem(tab);
            if (!descendants.length || !item.isConnected) continue;
            if (item.nextElementSibling === descendants[0]) continue;
            for (const descendant of descendants) {
                descendant.classList.remove("folded-hidden");
                setDepth(descendant, getDepth(descendant) - 1);
            }
            makeTabNotFoldable(item);
            updateFoldable(descendants[0].parentElement);
        }
        draggedSubtrees = [];
    };

    addKeyListener(
        "sidebar",
        "p",
        () => oneLevelHigher(state.currentTab),
        "Promote current tab one level higher",
    );
    addKeyListener(
        "sidebar",
        "t",
        () => promoteTab(state.currentTab, 0),
        "Promote current tab to the top",
    );
    addKeyListener(
        "sidebar",
        "c",
        () => promoteChildren(state.currentTab),
        "Promote tab's children",
    );

    addCommand("promoteTab", {
        string: "Tree: promote tab one level higher",
        fn: oneLevelHigher,
    });
    addCommand("promoteTabToRoot", {
        string: "Tree: promote tab to the top",
        fn: () => promoteTab(gBrowser.selectedTab, 0),
    });
    addCommand("promoteTabChildren", {
        string: "Tree: promote tab's children",
        fn: () => promoteChildren(gBrowser.selectedTab),
    });

    // a little hack for now.
    setTimeout(() => {
        const tabs = getVisibleTabs();
        tabs.forEach(restoreDepth);
        for (const tab of tabs) {
            const nextTab = tab.nextElementSibling;
            if (nextTab && getDepth(tab) < getDepth(nextTab)) {
                makeTabFoldable(tab);
            }
        }
    }, 100);

    gBrowser.tabContainer.addEventListener("click", (ev) => {
        if (!ev.target.matches(".tab-close-button")) return;
        const tab = ev.target.closest("tab");
        gBrowser.removeTab(tab, { animate: true });
    });
    gBrowser.tabContainer.addEventListener("TabOpen", onNewTabOpen);
    gBrowser.tabContainer.addEventListener("TabMove", onTabMove);
    gBrowser.tabContainer.addEventListener("TabPinned", onTabPinned);
    window.addEventListener("TabClose", onTabClose, true);
    gBrowser.tabContainer.addEventListener("SSTabRestoring", onTabRestored);

    const origAddAdjacentNewTab = gBrowser.addAdjacentNewTab;
    gBrowser.addAdjacentNewTab = function (tab) {
        adjacentTab = tab;
        try {
            // Dispatches TabOpen synchronously.
            return origAddAdjacentNewTab.call(this, tab);
        } finally {
            adjacentTab = null;
        }
    };

    // Split handlers
    const origSplitTabs = gZenViewSplitter.splitTabs;
    const origRemoveGroup = gZenViewSplitter.removeGroup;
    gZenViewSplitter.splitTabs = function (...args) {
        const depth = getDepth(gBrowser.selectedTab);
        const wasFoldable = isFoldable(gBrowser.selectedTab);
        const result = origSplitTabs.apply(this, args);
        for (const tab of result.tabs) {
            setDepth(tab, 0);
            makeTabNotFoldable(tab);
        }
        const group = document.getElementById(result.groupId);
        setDepth(group, depth);
        const nextTab = group.nextElementSibling;
        if (wasFoldable && nextTab && getDepth(nextTab) > depth) makeTabFoldable(group);
        // Since splitting moves tabs, the previous tab may lose the "foldable"
        // status because the group didn't have the depth set yet.
        const prevTab = group.previousElementSibling;
        if (prevTab && getDepth(prevTab) < depth) makeTabFoldable(prevTab);
        return result;
    };
    gZenViewSplitter.removeGroup = function (...args) {
        const group = this._data[args[0]];
        const groupDepth = getDepth(document.getElementById(group.groupId));
        for (const tab of group.tabs) {
            setDepth(tab, groupDepth);
            makeTabNotFoldable(tab);
        }
        return origRemoveGroup.apply(this, args);
    };
}
