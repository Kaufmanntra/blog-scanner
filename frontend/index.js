// Only allow same-origin absolute paths or http(s) URLs as link targets.
// Blocks javascript:, data:, and other dangerous schemes from untrusted
// feed/LLM content that ends up in href attributes.
function sanitizeUrl(url) {
    if (typeof url !== "string") return "#";
    const trimmed = url.trim();
    if (trimmed.startsWith("/")) return trimmed;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return "#";
}

// Helper to build an anchor without ever using innerHTML.
function createLink(href, text, { external = false } = {}) {
    const a = document.createElement("a");
    a.href = sanitizeUrl(href);
    a.textContent = text;
    if (external) {
        a.target = "_blank";
        a.rel = "noopener noreferrer";
    }
    return a;
}

document.addEventListener("DOMContentLoaded", () => {
    // Tab Elements
    const panelScanner = document.getElementById("panel-scanner");
    const panelQa = document.getElementById("panel-qa");
    const panelSaved = document.getElementById("panel-saved");

    // Scanner Elements
    const btnScan = document.getElementById("btn-scan");
    const blogList = document.getElementById("blog-list");
    const projectId = document.getElementById("project-id");
    const emptyState = document.getElementById("empty-state");
    const loadingState = document.getElementById("loading-state");
    const articlesGrid = document.getElementById("articles-grid");
    const statusBar = document.getElementById("status-bar");

    // Q&A Elements
    const btnAsk = document.getElementById("btn-ask");
    const chatInput = document.getElementById("chat-input");
    const chatFeed = document.getElementById("chat-feed");

    // Saved Articles Elements
    const savedEmptyState = document.getElementById("saved-empty-state");
    const savedArticlesGrid = document.getElementById("saved-articles-grid");

    // Tab Navigation
    // Views: "scanner", "qa", "saved" are main panels; "sources" exists only on
    // mobile, where CSS shows the sidebar as a full screen (body[data-view]).
    // The desktop sidebar keeps highlighting the last main panel.
    const mainPanels = { scanner: panelScanner, qa: panelQa, saved: panelSaved };
    const viewButtons = document.querySelectorAll("[data-view]:not(body)");
    const canHover = window.matchMedia("(hover: hover)");
    let mainView = "scanner";

    function showView(view) {
        document.body.dataset.view = view;
        if (mainPanels[view]) {
            mainView = view;
            Object.entries(mainPanels).forEach(([name, panel]) => {
                panel.classList.toggle("hidden", name !== view);
            });
        }

        viewButtons.forEach(btn => {
            const isMobileTab = btn.classList.contains("mobile-tab");
            const active = btn.dataset.view === (isMobileTab ? view : mainView);
            btn.classList.toggle("active", active);
            if (isMobileTab) {
                if (active) btn.setAttribute("aria-current", "page");
                else btn.removeAttribute("aria-current");
            }
        });

        // On mobile the whole page scrolls; start each tab at the top.
        window.scrollTo(0, 0);

        if (view === "saved") loadSavedArticles();
        // Don't pop up the on-screen keyboard on touch devices.
        if (view === "qa" && canHover.matches) chatInput.focus();
    }

    viewButtons.forEach(btn => {
        btn.addEventListener("click", () => showView(btn.dataset.view));
    });

    // Scan results persistence (survives page reloads within the browser tab).
    // Each entry: { article, saved } where `saved` is null or the include
    // response ({ file_path, similar_articles }). Excluded articles are dropped.
    const SCAN_STORAGE_KEY = "blogScanner.scanResults";
    let scanEntries = [];

    function persistScan() {
        try {
            sessionStorage.setItem(SCAN_STORAGE_KEY, JSON.stringify(scanEntries));
        } catch (error) {
            console.warn("Could not persist scan results:", error);
        }
    }

    function restoreScan() {
        try {
            const parsed = JSON.parse(sessionStorage.getItem(SCAN_STORAGE_KEY));
            if (!Array.isArray(parsed)) return;
            scanEntries = parsed.filter(e => e && typeof e.article === "object" && e.article);
        } catch (error) {
            console.warn("Could not restore scan results:", error);
            scanEntries = [];
        }
        if (scanEntries.length > 0) {
            renderArticles();
            emptyState.classList.add("hidden");
            articlesGrid.classList.remove("hidden");
        }
    }

    function basename(path) {
        return String(path || "").split("/").pop();
    }

    // Reset cards marked "saved" whose file no longer exists in the repository
    // (deleted in the Saved tab, another browser tab, or on the server), so
    // they offer "Include" again instead of linking to a missing file.
    function reconcileScan(isStillSaved) {
        let changed = false;
        scanEntries.forEach(entry => {
            if (entry.saved && !isStillSaved(basename(entry.saved.file_path))) {
                entry.saved = null;
                changed = true;
            }
        });
        if (changed) {
            persistScan();
            renderArticles();
        }
    }

    async function reconcileScanWithRepository() {
        if (!scanEntries.some(entry => entry.saved)) return;
        try {
            const res = await fetch("/api/articles");
            if (!res.ok) return;
            const data = await res.json();
            const filenames = new Set((data.articles || []).map(a => a.filename));
            reconcileScan(name => filenames.has(name));
        } catch (error) {
            console.warn("Could not reconcile scan results:", error);
        }
    }

    // Initialize Page
    async function init() {
        try {
            const res = await fetch("/api/blogs");
            const data = await res.json();
            
            // Render Active Project ID
            projectId.textContent = data.project_id || "None";

            renderBlogList(data.blogs || []);
        } catch (error) {
            console.error("Initialization error:", error);
            projectId.textContent = "Error";
            blogList.innerHTML = '<li class="loading-item">Error loading feeds</li>';
        }
    }

    // Sources (blog feeds) management
    const addSourceForm = document.getElementById("add-source-form");
    const sourceUrlInput = document.getElementById("source-url");
    const sourceNameInput = document.getElementById("source-name");
    const btnAddSource = document.getElementById("btn-add-source");
    const addSourceMessage = document.getElementById("add-source-message");

    function renderBlogList(blogs) {
        blogList.replaceChildren();
        if (blogs.length === 0) {
            const li = document.createElement("li");
            li.className = "loading-item";
            li.textContent = "No blogs configured";
            blogList.appendChild(li);
            return;
        }
        blogs.forEach(blog => {
            const li = document.createElement("li");
            li.className = "blog-item";
            li.title = blog.url;

            const name = document.createElement("span");
            name.className = "blog-item-name";
            name.textContent = blog.name;

            const btnRemove = document.createElement("button");
            btnRemove.type = "button";
            btnRemove.className = "btn-remove-source";
            btnRemove.textContent = "×";
            btnRemove.setAttribute("aria-label", `Remove ${blog.name}`);
            btnRemove.addEventListener("click", () => handleRemoveSource(blog, btnRemove));

            li.append(name, btnRemove);
            blogList.appendChild(li);
        });
    }

    async function reloadBlogList() {
        const res = await fetch("/api/blogs");
        const data = await res.json();
        renderBlogList(data.blogs || []);
    }

    function showSourceMessage(message, type) {
        addSourceMessage.textContent = message;
        addSourceMessage.className = `add-source-message ${type}`;
    }

    addSourceForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const url = sourceUrlInput.value.trim();
        if (!url) return;

        btnAddSource.disabled = true;
        btnAddSource.querySelector("span").textContent = "Checking feed...";
        addSourceMessage.classList.add("hidden");

        try {
            const res = await fetch("/api/blogs", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url, name: sourceNameInput.value.trim() })
            });
            const data = await res.json();

            if (res.ok && data.status === "success") {
                sourceUrlInput.value = "";
                sourceNameInput.value = "";
                showSourceMessage(`Added "${data.blog.name}" (${data.item_count} articles in feed).`, "success");
                await reloadBlogList();
            } else {
                showSourceMessage(data.detail || "Failed to add source.", "error");
            }
        } catch (error) {
            console.error("Add source error:", error);
            showSourceMessage("Connection error while adding source.", "error");
        } finally {
            btnAddSource.disabled = false;
            btnAddSource.querySelector("span").textContent = "+ Add Source";
        }
    });

    async function handleRemoveSource(blog, btnRemove) {
        if (!confirm(`Remove source "${blog.name}"?`)) return;

        btnRemove.disabled = true;
        try {
            const res = await fetch("/api/blogs", {
                method: "DELETE",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url: blog.url })
            });
            const data = await res.json();

            if (res.ok && data.status === "success") {
                showSourceMessage(`Removed "${blog.name}".`, "success");
                await reloadBlogList();
            } else {
                btnRemove.disabled = false;
                showSourceMessage(data.detail || "Failed to remove source.", "error");
            }
        } catch (error) {
            console.error("Remove source error:", error);
            btnRemove.disabled = false;
            showSourceMessage("Connection error while removing source.", "error");
        }
    }

    // Show status bar info helper
    function showStatus(message, type = "info") {
        statusBar.className = `status-bar ${type}`;
        statusBar.querySelector(".status-message")
            ? (statusBar.querySelector(".status-message").textContent = message)
            : (statusBar.textContent = message);
        statusBar.classList.remove("hidden");
        
        // Hide status bar after 8 seconds
        setTimeout(() => {
            statusBar.classList.add("hidden");
        }, 8000);
    }

    // Scan Feeds
    btnScan.addEventListener("click", async () => {
        // Toggle Loading UI
        emptyState.classList.add("hidden");
        articlesGrid.classList.add("hidden");
        loadingState.classList.remove("hidden");
        
        btnScan.disabled = true;
        btnScan.querySelector("span").textContent = "Scanning Feeds...";
        
        try {
            const res = await fetch("/api/scan", {
                method: "POST"
            });
            const data = await res.json();
            
            loadingState.classList.add("hidden");
            
            if (data.new_articles && data.new_articles.length > 0) {
                scanEntries = data.new_articles.map(article => ({ article, saved: null }));
                persistScan();
                renderArticles();
                articlesGrid.classList.remove("hidden");
                showStatus(`Scan complete. Found ${data.new_articles.length} new articles.`, "success");
            } else {
                scanEntries = [];
                persistScan();
                articlesGrid.innerHTML = "";
                emptyState.classList.remove("hidden");
                showStatus("Scan complete. No new articles found.", "info");
            }
        } catch (error) {
            console.error("Scan error:", error);
            loadingState.classList.add("hidden");
            emptyState.classList.remove("hidden");
            showStatus("Error occurred while scanning feeds.", "error");
        } finally {
            btnScan.disabled = false;
            btnScan.querySelector("span").textContent = "Scan Feeds";
        }
    });

    // Render Articles Grid
    function renderArticles() {
        articlesGrid.innerHTML = "";

        scanEntries.forEach((entry, index) => {
            const article = entry.article;
            const card = document.createElement("article");
            card.className = "article-card";
            card.id = `card-${index}`;
            
            // Header
            const header = document.createElement("div");
            header.className = "card-header";
            const blogTag = document.createElement("span");
            blogTag.className = "blog-tag";
            blogTag.textContent = article.blog_name;
            header.appendChild(blogTag);

            // Title
            const title = document.createElement("h2");
            title.appendChild(createLink(article.url, article.title, { external: true }));

            // Body (Short summary)
            const body = document.createElement("div");
            body.className = "card-body";
            const bodyP = document.createElement("p");
            bodyP.textContent = article.short_summary;
            body.appendChild(bodyP);
            
            // Footer (Actions)
            const footer = document.createElement("div");
            footer.className = "card-footer";

            if (entry.saved) {
                renderSaveInfo(footer, entry.saved);
            } else {
                const btnExclude = document.createElement("button");
                btnExclude.className = "btn btn-secondary btn-danger-outline";
                btnExclude.textContent = "Exclude";
                btnExclude.addEventListener("click", () => handleExclude(entry, card));

                const btnInclude = document.createElement("button");
                btnInclude.className = "btn btn-primary btn-success";
                btnInclude.textContent = "Include";
                btnInclude.addEventListener("click", () => handleInclude(entry, card, btnInclude, btnExclude));

                footer.appendChild(btnExclude);
                footer.appendChild(btnInclude);
            }

            card.appendChild(header);
            card.appendChild(title);
            card.appendChild(body);
            card.appendChild(footer);
            
            articlesGrid.appendChild(card);
        });
    }

    // Exclude Article
    async function handleExclude(entry, card) {
        const article = entry.article;
        try {
            const res = await fetch("/api/exclude", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ url: article.url })
            });
            const data = await res.json();

            if (data.status === "success") {
                scanEntries = scanEntries.filter(e => e !== entry);
                persistScan();
                // Add fade-out transition
                card.classList.add("removed");
                setTimeout(() => {
                    card.remove();
                    // If grid is empty, show empty state
                    if (articlesGrid.children.length === 0) {
                        articlesGrid.classList.add("hidden");
                        emptyState.classList.remove("hidden");
                    }
                }, 350);
            }
        } catch (error) {
            console.error("Exclude error:", error);
            showStatus("Failed to exclude article.", "error");
        }
    }

    // Include/Save Article
    // Render the "saved" info (file link + similar articles) into a card footer
    function renderSaveInfo(footer, saved) {
        footer.replaceChildren();

        const info = document.createElement("div");
        info.className = "save-success-info";

        const savedSpan = document.createElement("span");
        savedSpan.append("✓ Saved successfully to: ");
        const savedLink = createLink(`/${saved.file_path}`, "", { external: true });
        const code = document.createElement("code");
        code.textContent = saved.file_path;
        savedLink.appendChild(code);
        savedSpan.appendChild(savedLink);
        info.appendChild(savedSpan);

        // Construct similar articles list
        if (Array.isArray(saved.similar_articles) && saved.similar_articles.length > 0) {
            info.appendChild(document.createElement("br"));
            const strong = document.createElement("strong");
            strong.textContent = "Similar articles linked:";
            info.appendChild(strong);

            const ul = document.createElement("ul");
            saved.similar_articles.forEach(sim => {
                const li = document.createElement("li");
                li.appendChild(createLink(`/${sim.file_path}`, sim.title, { external: true }));
                li.append(` (Similarity: ${Number(sim.similarity).toFixed(2)})`);
                ul.appendChild(li);
            });
            info.appendChild(ul);
        }

        footer.appendChild(info);
    }

    async function handleInclude(entry, card, btnInclude, btnExclude) {
        const article = entry.article;
        // Disable actions during save
        btnInclude.disabled = true;
        btnExclude.disabled = true;
        btnInclude.textContent = "Saving...";
        
        try {
            const res = await fetch("/api/include", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    title: article.title,
                    url: article.url,
                    summary: article.summary,
                    short_summary: article.short_summary,
                    blog_name: article.blog_name
                })
            });
            const data = await res.json();
            
            if (data.status === "success") {
                entry.saved = {
                    file_path: data.file_path,
                    similar_articles: data.similar_articles || []
                };
                persistScan();
                renderSaveInfo(card.querySelector(".card-footer"), entry.saved);
            } else {
                btnInclude.disabled = false;
                btnExclude.disabled = false;
                btnInclude.textContent = "Include";
                showStatus("Failed to save article.", "error");
            }
        } catch (error) {
            console.error("Save error:", error);
            btnInclude.disabled = false;
            btnExclude.disabled = false;
            btnInclude.textContent = "Include";
            showStatus("Error occurred while saving article.", "error");
        }
    }

    // Q&A Functions
    async function submitQuestion() {
        const text = chatInput.value.trim();
        if (!text) return;

        // Render User Bubble
        appendChatBubble(text, "user");
        chatInput.value = "";
        
        // Disable Controls
        chatInput.disabled = true;
        btnAsk.disabled = true;

        // Render Loading Indicator Bubble
        const loadingBubble = appendChatBubble("", "bot loading");
        loadingBubble.innerHTML = `
            <div class="dot-pulse"></div>
            <div class="dot-pulse"></div>
            <div class="dot-pulse"></div>
        `;

        try {
            const res = await fetch("/api/query", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ query: text })
            });
            const data = await res.json();
            
            // Remove loading indicator bubble
            loadingBubble.remove();

            if (res.status === 200) {
                // Render Bot Bubble with Answer and sources
                const botBubble = appendChatBubble(data.answer, "bot");
                
                if (data.sources && data.sources.length > 0) {
                    const sourcesDiv = document.createElement("div");
                    sourcesDiv.className = "sources-list";

                    const strong = document.createElement("strong");
                    strong.textContent = "Sources:";
                    sourcesDiv.appendChild(strong);

                    const ul = document.createElement("ul");
                    data.sources.forEach(src => {
                        const li = document.createElement("li");
                        li.appendChild(createLink(`/${src.file_path}`, src.title, { external: true }));
                        ul.appendChild(li);
                    });
                    sourcesDiv.appendChild(ul);

                    botBubble.appendChild(sourcesDiv);
                }
            } else {
                appendChatBubble("Sorry, I encountered an error while searching your repository: " + (data.detail || "Unknown error"), "bot");
            }
        } catch (error) {
            console.error("Q&A query error:", error);
            loadingBubble.remove();
            appendChatBubble("Sorry, a connection error occurred while querying the server.", "bot");
        } finally {
            chatInput.disabled = false;
            btnAsk.disabled = false;
            chatInput.focus();
        }
    }

    function appendChatBubble(text, className) {
        const bubble = document.createElement("div");
        bubble.className = `chat-bubble ${className}`;
        
        if (text) {
            const p = document.createElement("p");
            p.textContent = text;
            bubble.appendChild(p);
        }
        
        chatFeed.appendChild(bubble);
        chatFeed.scrollTop = chatFeed.scrollHeight;
        return bubble;
    }

    // Q&A Action Events
    btnAsk.addEventListener("click", submitQuestion);
    chatInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submitQuestion();
        }
    });

    // Saved Articles Functions
    async function loadSavedArticles() {
        savedArticlesGrid.innerHTML = "";
        savedEmptyState.classList.add("hidden");
        savedArticlesGrid.classList.add("hidden");

        try {
            const res = await fetch("/api/articles");
            const data = await res.json();

            const filenames = new Set((data.articles || []).map(a => a.filename));
            reconcileScan(name => filenames.has(name));

            if (data.articles && data.articles.length > 0) {
                renderSavedArticles(data.articles);
                savedArticlesGrid.classList.remove("hidden");
            } else {
                savedEmptyState.classList.remove("hidden");
            }
        } catch (error) {
            console.error("Failed to load saved articles:", error);
            savedEmptyState.classList.remove("hidden");
            showStatus("Failed to load saved articles from repository.", "error");
        }
    }

    // Articles saved before the blog name was stored: guess from the URL.
    function legacyBlogLabel(url) {
        url = url || "";
        if (url.includes("blog.google")) return "Google Research";
        if (url.includes("research.facebook") || url.includes("metacareers")) return "Meta";
        if (url.includes("netflixtechblog")) return "Netflix Tech";
        if (url.includes("aws.amazon")) return "AWS ML";
        return "Curated";
    }

    function hostnameOf(url) {
        try {
            return new URL(url).hostname.replace(/^www\./, "");
        } catch {
            return url;
        }
    }

    function renderSavedArticles(articles) {
        articles.forEach((art, index) => {
            const card = document.createElement("article");
            card.className = "article-card";
            card.id = `saved-card-${index}`;

            // Header
            const header = document.createElement("div");
            header.className = "card-header";
            const blogTag = document.createElement("span");
            blogTag.className = "blog-tag";
            blogTag.textContent = art.blog_name || legacyBlogLabel(art.url);
            header.appendChild(blogTag);

            // Title
            const title = document.createElement("h2");
            title.appendChild(
                createLink(`/knowledge_base/${encodeURIComponent(art.filename)}`, art.title, { external: true })
            );

            // Body: short summary like in the scanner, then date and source
            const body = document.createElement("div");
            body.className = "card-body";
            if (art.short_summary) {
                const summaryP = document.createElement("p");
                summaryP.textContent = art.short_summary;
                body.appendChild(summaryP);
            }

            const meta = document.createElement("p");
            meta.className = "card-meta";
            const date = (art.date || "").split(" ")[0];
            meta.append(`Saved ${date || "unknown date"}`);
            if (art.url) {
                meta.append(" · ");
                meta.appendChild(createLink(art.url, hostnameOf(art.url), { external: true }));
            }
            body.appendChild(meta);

            // Footer
            const footer = document.createElement("div");
            footer.className = "card-footer";

            const btnDelete = document.createElement("button");
            btnDelete.className = "btn btn-secondary btn-danger-outline";
            btnDelete.textContent = "Delete";
            btnDelete.addEventListener("click", () => handleDeleteSavedArticle(art, card));

            const btnOpen = document.createElement("a");
            btnOpen.className = "btn btn-primary";
            btnOpen.href = `/knowledge_base/${encodeURIComponent(art.filename)}`;
            btnOpen.target = "_blank";
            btnOpen.textContent = "Open Summary";

            footer.appendChild(btnDelete);
            footer.appendChild(btnOpen);

            card.appendChild(header);
            card.appendChild(title);
            card.appendChild(body);
            card.appendChild(footer);

            savedArticlesGrid.appendChild(card);
        });
    }

    async function handleDeleteSavedArticle(article, card) {
        if (!confirm(`Are you sure you want to delete the summary for "${article.title}"?`)) {
            return;
        }

        try {
            const res = await fetch(`/api/articles/${article.filename}`, {
                method: "DELETE"
            });
            const data = await res.json();

            if (data.status === "success") {
                reconcileScan(name => name !== article.filename);
                card.classList.add("removed");
                setTimeout(() => {
                    card.remove();
                    if (savedArticlesGrid.children.length === 0) {
                        savedArticlesGrid.classList.add("hidden");
                        savedEmptyState.classList.remove("hidden");
                    }
                }, 350);
                showStatus("Article deleted successfully.", "success");
            } else {
                showStatus("Failed to delete article.", "error");
            }
        } catch (error) {
            console.error("Delete saved article error:", error);
            showStatus("Error occurred while deleting article.", "error");
        }
    }

    // Run Initialization
    restoreScan();
    reconcileScanWithRepository();
    init();
});
