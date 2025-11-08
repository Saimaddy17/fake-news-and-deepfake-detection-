// Content script with compose box monitoring and pre-post warnings

// ----------------------------------------------------
// 1. Configuration and Cache Setup
// ----------------------------------------------------

const GEMINI_MODEL = 'gemini-2.5-flash-preview-05-20';
// NOTE: API Key is left as is from the original file
const API_KEY = "AIzaSyDLKhAwIq7PRumlN6Ezp1FQO5tFWtiHzBE"; 
const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${API_KEY}`;

const RETRY_COUNT = 2;
const INITIAL_RETRY_DELAY = 1000;

// Rate limiting
const MAX_REQUESTS_PER_MINUTE = 8;
const requestTimestamps = [];

// Cache
const tweetCache = new Map();
const MAX_CACHE_SIZE = 100;

// Compose box monitoring
let lastCheckedContent = '';
let composeCheckTimeout = null;
let currentComposeIndicator = null;

// ----------------------------------------------------
// 2. Utility Functions & Platform Detection
// ----------------------------------------------------

/**
 * Determines the current social media platform based on the URL.
 * @returns {'twitter' | 'facebook' | 'unknown'}
 */
function getCurrentPlatform() {
    const hostname = window.location.hostname;
    if (hostname.includes('twitter.com') || hostname.includes('x.com')) {
        return 'twitter';
    }
    if (hostname.includes('facebook.com')) {
        return 'facebook';
    }
    return 'unknown';
}

/**
 * Provides platform-specific CSS selectors.
 */
const platformSelectors = {
    twitter: {
        postText: '[data-testid="tweetText"]',
        postContainer: '[data-testid="cellInnerDiv"]',
        actionContainer: '[role="group"]', // The container where like/retweet buttons are
        composeBox: [
            'div[data-testid="tweetTextarea_0"]',
            'div[contenteditable="true"][data-testid^="tweetTextarea"]',
            'div[contenteditable="true"][role="textbox"]'
        ]
    },
    facebook: {
        // Facebook's DOM is complex and variable, using broad selectors for post content and container.
        // Post Text: Find post content typically inside roles like 'article' or specific divs.
        // Added a selector for text nodes that appear under the main post message structure
        postText: '[role="article"] [data-testid="post_message"] > div, [role="article"] [data-testid="post_message"] > div:first-child',
        postContainer: '[role="article"]',
        // Action Container: Find the row containing like/comment buttons.
        actionContainer: 'div[role="article"] [role="toolbar"]',
        // Compose Box: The main textarea. This is a common selector for Facebook/Meta composer.
        composeBox: [
            'div[contenteditable="true"][aria-label*="What\'s on your mind"]',
            'div[contenteditable="true"][role="textbox"]' // General fallback for other dialogs
        ]
    }
};

function simpleHash(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    return hash.toString();
}

function canMakeRequest() {
    const now = Date.now();
    const oneMinuteAgo = now - 60000;
    
    while (requestTimestamps.length > 0 && requestTimestamps[0] < oneMinuteAgo) {
        requestTimestamps.shift();
    }
    
    return requestTimestamps.length < MAX_REQUESTS_PER_MINUTE;
}

function recordRequest() {
    requestTimestamps.push(Date.now());
}

function getCachedResult(text) {
    const hash = simpleHash(text);
    return tweetCache.get(hash) || null;
}

function cacheResult(text, result) {
    const hash = simpleHash(text);
    
    if (tweetCache.size >= MAX_CACHE_SIZE) {
        const firstKey = tweetCache.keys().next().value;
        tweetCache.delete(firstKey);
    }
    
    tweetCache.set(hash, result);
}

// ----------------------------------------------------
// 3. API Functions (Unchanged)
// ----------------------------------------------------

const fetchWithRetry = async (url, options, retries = RETRY_COUNT) => {
    for (let i = 0; i < retries; i++) {
        try {
            const response = await fetch(url, options);
            if (!response.ok) {
                const errorText = await response.text();
                
                if (response.status === 429) {
                    throw new Error('QUOTA_EXCEEDED');
                }
                
                throw new Error(`HTTP error! status: ${response.status}`);
            }
            return response;
        } catch (error) {
            if (error && error.message === 'QUOTA_EXCEEDED') {
                throw error;
            }
            
            if (i === retries - 1) throw error;
            const delay = INITIAL_RETRY_DELAY * Math.pow(2, i);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
};

const getResultStyles = (score) => {
    if (score >= 0.7) return { text: 'Authentic', color: 'green', bgColor: '#ecfdf5', icon: '✅' };
    if (score <= 0.3) return { text: 'FAKE Warning', color: 'red', bgColor: '#fff1f2', icon: '❌' };
    return { text: 'Uncertain', color: 'orange', bgColor: '#fffdf2', icon: '⚠' };
};

// Enhanced schema for compose box checking
const composeResponseSchema = {
    type: "OBJECT",
    properties: {
        authenticityScore: { type: "NUMBER" },
        inappropriateContent: { type: "BOOLEAN" },
        contentWarnings: { type: "ARRAY", items: { type: "STRING" } },
        recommendation: { type: "STRING" }
    },
    propertyOrdering: ["authenticityScore", "inappropriateContent", "contentWarnings", "recommendation"]
};

const responseSchema = {
    type: "OBJECT",
    properties: {
        score: { type: "NUMBER" },
        features: { type: "ARRAY", items: { type: "STRING" } }
    },
    propertyOrdering: ["score", "features"]
};

const systemInstruction = `You are the Smart Authenticity Check extension engine. Analyze the provided post text for misinformation, sensationalism, and fake news indicators. Output strictly as JSON. Score 0.0 (fake) to 1.0 (authentic). Keep the features array concise.`;

const composeSystemInstruction = `You are a content moderation AI. Analyze the provided text that a user is about to post on social media. Check for:
1. Misinformation or fake news (authenticityScore: 0.0 to 1.0)
2. Inappropriate content including nudity, violence, hate speech, or offensive material (inappropriateContent: true/false)
3. List specific warnings in contentWarnings array
4. Provide a recommendation: "safe_to_post", "review_before_posting", or "do_not_post"
Output strictly as JSON.`;

/**
 * Check authenticity for existing posts
 */
async function checkAuthenticity(text) {
    const cached = getCachedResult(text);
    if (cached) {
        console.log('✅ Using cached result');
        return cached;
    }
    
    if (!canMakeRequest()) {
        console.warn('⚠ Rate limit reached');
        return { 
            score: 0.5, 
            features: ['Rate limit reached. Please wait.'] 
        };
    }
    
    recordRequest();
    
    const userQuery = `Analyze the following post for authenticity:\n${text}`;
    
    const payload = {
        contents: [{ parts: [{ text: userQuery }] }],
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: responseSchema
        }
    };

    const options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    };

    try {
        const response = await fetchWithRetry(API_URL, options);
        const apiResult = await response.json();
        
        const jsonText = apiResult?.candidates?.[0]?.content?.parts?.[0]?.text;
        
        if (!jsonText) {
            throw new Error("API returned empty response.");
        }
        
        const parsedData = JSON.parse(jsonText);
        
        if (typeof parsedData.score !== 'number') {
            throw new Error("Invalid score format.");
        }

        cacheResult(text, parsedData);
        return parsedData;

    } catch (error) {
        if (error && error.message === 'QUOTA_EXCEEDED') {
            console.error('❌ QUOTA EXCEEDED');
            return { 
                score: 0.5, 
                features: ['⚠ API quota exceeded.'] 
            };
        }
        
        console.error("❌ Check failed:", error && error.message ? error.message : error);
        return { 
            score: 0.5, 
            features: [`Error: ${error && error.message ? error.message : String(error)}`] 
        };
    }
}

/**
 * Enhanced check for compose box content
 */
async function checkComposeContent(text) {
    if (!canMakeRequest()) {
        return null;
    }
    
    recordRequest();
    
    const userQuery = `Analyze this content that a user wants to post:\n${text}`;
    
    const payload = {
        contents: [{ parts: [{ text: userQuery }] }],
        systemInstruction: { parts: [{ text: composeSystemInstruction }] },
        generationConfig: {
            responseMimeType: "application/json",
            responseSchema: composeResponseSchema
        }
    };

    const options = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    };

    try {
        const response = await fetchWithRetry(API_URL, options);
        const apiResult = await response.json();
        
        const jsonText = apiResult?.candidates?.[0]?.content?.parts?.[0]?.text;
        
        if (!jsonText) {
            throw new Error("API returned empty response.");
        }
        
        const parsedData = JSON.parse(jsonText);
        return parsedData;

    } catch (error) {
        console.error("❌ Compose check failed:", error.message);
        return null;
    }
}

// ----------------------------------------------------
// 4. Inline Compose Box Indicator (COMPACT VERSION)
// ----------------------------------------------------

/**
 * Creates a compact inline indicator below the compose box
 */
function createInlineIndicator(analysis, composeBox) {
    // Remove existing indicator
    if (currentComposeIndicator) {
        currentComposeIndicator.remove();
        currentComposeIndicator = null;
    }
    
    const isProblematic = analysis.inappropriateContent || analysis.authenticityScore < 0.4;
    const isCaution = analysis.authenticityScore < 0.7 && analysis.authenticityScore >= 0.4;
    const isSafe = !isProblematic && !isCaution;
    
    const indicator = document.createElement('div');
    indicator.id = 'sae-compose-indicator';
    currentComposeIndicator = indicator;
    
    let bgColor, borderColor, textColor, icon, title;
    
    if (isSafe) {
        bgColor = '#d1fae5';
        borderColor = '#10b981';
        textColor = '#065f46';
        icon = '✅';
        title = 'Safe to Post';
    } else if (isProblematic) {
        bgColor = '#fee2e2';
        borderColor = '#dc2626';
        textColor = '#7f1d1d';
        icon = '🚫';
        title = 'Warning: Content Issues';
    } else {
        bgColor = '#fef3c7';
        borderColor = '#f59e0b';
        textColor = '#78350f';
        icon = '⚠';
        title = 'Caution: Review Content';
    }
    
    // Positioning in the top-right corner with fixed position
    indicator.style.cssText = `
        position: fixed;
        right: 20px;
        top: 80px;
        padding: 12px 16px;
        background-color: ${bgColor};
        border: 2px solid ${borderColor};
        border-radius: 8px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        animation: slideInRight 0.3s ease-out;
        font-size: 11px;
        width: 280px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        z-index: 10000;
    `;
    
    const score = Math.round(analysis.authenticityScore * 100);
    
    // Build warnings list as bullet points
    const warningsList = !isSafe && analysis.contentWarnings && analysis.contentWarnings.length > 0
        ? analysis.contentWarnings.map(w => `• ${w}`).join('<br>')
        : '';
    
    indicator.innerHTML = `
        <style>
            @keyframes slideInRight {
                from { 
                    opacity: 0; 
                    transform: translateX(20px);
                }
                to { 
                    opacity: 1; 
                    transform: translateX(0);
                }
            }
            @keyframes fadeOut {
                to { 
                    opacity: 0; 
                    transform: translateX(20px);
                }
            }
        </style>
        <div style="position: relative;">
            <button onclick="this.closest('#sae-compose-indicator').remove()" style="
                position: absolute;
                top: -8px;
                right: -8px;
                background: transparent;
                border: none;
                color: ${textColor};
                font-size: 16px;
                cursor: pointer;
                padding: 0;
                line-height: 1;
                opacity: 0.6;
            ">×</button>
            <div style="display: flex; align-items: flex-start; gap: 10px;">
                <span style="font-size: 20px; line-height: 1; flex-shrink: 0;">${icon}</span>
                <div style="flex: 1; min-width: 0;">
                    <div style="margin-bottom: 6px;">
                        <strong style="color: ${textColor}; font-size: 13px; display: block; margin-bottom: 2px;">${title}</strong>
                        <span style="font-size: 10px; color: ${textColor}; opacity: 0.7; font-weight: 600;">${score}%</span>
                    </div>
                    ${warningsList ? `
                        <div style="color: ${textColor}; font-size: 11px; line-height: 1.5; margin-bottom: 8px;">
                            ${warningsList}
                        </div>
                    ` : ''}
                    ${!isSafe 
                        ? `<div style="text-align: center; padding: 6px; background-color: ${borderColor}20; border-radius: 4px;">
                            <span style="font-size: 11px; color: ${textColor}; font-weight: 700;">
                                Recommendation: ${analysis.recommendation === 'do_not_post' ? 'DO NOT POST' : analysis.recommendation === 'review_before_posting' ? 'REVIEW BEFORE POSTING' : 'SAFE TO POST'}
                            </span>
                           </div>` 
                        : ''}
                </div>
            </div>
        </div>
    `;
    
    // Append to body for fixed positioning
    document.body.appendChild(indicator);
    
    // Auto-dismiss safe indicators after 4 seconds
    if (isSafe) {
        setTimeout(() => {
            if (indicator.parentNode) {
                indicator.style.animation = 'fadeOut 0.3s ease-out';
                setTimeout(() => indicator.remove(), 300);
            }
        }, 4000);
    }
}

/**
 * Compact loading indicator (unchanged)
 */
function showLoadingIndicator(composeBox) {
    if (currentComposeIndicator) {
        currentComposeIndicator.remove();
    }
    
    const indicator = document.createElement('div');
    indicator.id = 'sae-compose-indicator';
    currentComposeIndicator = indicator;
    
    // Use fixed positioning like the main indicator for consistency on both platforms
    indicator.style.cssText = `
        position: fixed;
        right: 20px;
        top: 80px;
        padding: 5px 8px;
        background-color: #eff6ff;
        border-left: 2px solid #3b82f6;
        border-radius: 4px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #1e40af;
        font-size: 11px;
        display: flex;
        align-items: center;
        gap: 5px;
        max-width: 150px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        z-index: 10000;
    `;
    
    indicator.innerHTML = `
        <div style="
            width: 10px;
            height: 10px;
            border: 2px solid #93c5fd;
            border-top-color: #3b82f6;
            border-radius: 50%;
            animation: spin 0.8s linear infinite;
        "></div>
        <span style="font-size: 10px;">Analyzing...</span>
        <style>
            @keyframes spin {
                to { transform: rotate(360deg); }
            }
        </style>
    `;
    
    document.body.appendChild(indicator);
}


/**
 * Monitor the compose box for content changes using platform-specific selectors.
 */
function monitorComposeBox() {
    const platform = getCurrentPlatform();
    if (platform === 'unknown') return;

    const selectors = platformSelectors[platform].composeBox;
    
    let composeBox = null;
    
    for (const selector of selectors) {
        const elements = document.querySelectorAll(selector);
        if (elements.length > 0) {
            // Get the first visible one
            for (const el of elements) {
                // Check visibility using offsetParent to handle hidden elements
                if (el.offsetParent !== null && el.textContent.trim().length > 0) {
                     // Ensure it's not a tiny hidden composer element
                    const rect = el.getBoundingClientRect();
                    if (rect.width > 50 && rect.height > 20) {
                        composeBox = el;
                        break;
                    }
                }
            }
            if (composeBox) break;
        }
    }
    
    if (!composeBox) return;
    
    const currentContent = composeBox.textContent.trim();
    
    // Only check if content has changed and is substantial (min 10 chars)
    if (currentContent === lastCheckedContent || currentContent.length < 10) {
        return;
    }
    
    lastCheckedContent = currentContent;
    console.log(`[${platform}] 🔍 New content detected:`, currentContent.substring(0, 50) + '...');
    
    // Show loading immediately
    showLoadingIndicator(composeBox);
    
    // Debounce - wait 1.5 seconds after user stops typing
    if (composeCheckTimeout) {
        clearTimeout(composeCheckTimeout);
    }
    
    composeCheckTimeout = setTimeout(async () => {
        console.log(`[${platform}] 🔍 Analyzing compose content...`);
        const analysis = await checkComposeContent(currentContent);
        
        if (analysis) {
            console.log('📊 Analysis result:', analysis);
            createInlineIndicator(analysis, composeBox);
        } else {
            // Remove loading if failed
            if (currentComposeIndicator) {
                currentComposeIndicator.remove();
                currentComposeIndicator = null;
            }
        }
    }, 1500);
}

// ----------------------------------------------------
// 5. Feed Post Monitoring 
// ----------------------------------------------------

const processedPosts = new WeakSet();

function createWarningBadge(result, score) {
    const styles = getResultStyles(score);
    const badge = document.createElement('div');
    const confidence = (score * 100).toFixed(0);

    badge.style.cssText = `
        display: inline-flex;
        align-items: center;
        padding: 4px 8px;
        margin-left: 8px;
        border-radius: 6px;
        font-weight: bold;
        font-size: 12px;
        color: white;
        background-color: ${styles.color === 'green' ? '#10b981' : styles.color === 'red' ? '#ef4444' : '#f59e0b'};
        cursor: pointer;
        box-shadow: 0 1px 3px rgba(0,0,0,0.1);
        user-select: none;
        max-width: 150px;
        z-index: 9999; /* Ensure badge is above post content */
    `;

    badge.innerHTML = `
        <span style="margin-right: 4px;">${styles.icon}</span>
        <span>${styles.text} (${confidence}%)</span>
    `;

    // Tooltip logic (unchanged)
    badge.onmouseenter = (e) => {
        const tooltip = document.createElement('div');
        tooltip.id = 'auth-tooltip';
        tooltip.style.cssText = `
            position: fixed; /* Use fixed for reliability */
            z-index: 10000;
            background-color: #333;
            color: white;
            padding: 10px;
            border-radius: 8px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.4);
            font-size: 14px;
            width: 300px;
            top: ${e.clientY + 15}px;
            left: ${e.clientX + 10}px;
        `;
        
        const featuresHtml = result.features.map(f => `<li>${f}</li>`).join('');
        tooltip.innerHTML = `
            <p style="font-weight: bold; margin-bottom: 5px;">Analysis Details:</p>
            <ul style="list-style-type: disc; margin-left: 20px;">${featuresHtml}</ul>
        `;
        document.body.appendChild(tooltip);
    };

    badge.onmouseleave = () => {
        const tooltip = document.getElementById('auth-tooltip');
        if (tooltip) tooltip.remove();
    };

    return badge;
}

/**
 * Processes a single social media post (Twitter/Facebook).
 */
async function processSinglePost(postTextEl, platform) {
    const selectors = platformSelectors[platform];
    const postContainer = postTextEl.closest(selectors.postContainer); 
    
    if (!postContainer || processedPosts.has(postContainer)) {
        return;
    }

    // Attempt to get text, favoring direct text content, falling back to innerText 
    // to potentially capture content from deeply nested elements on Facebook.
    let text = postTextEl.textContent.trim();

    if (text.length < 10) {
        return;
    }

    processedPosts.add(postContainer);

    // Find the dedicated action container (Twitter's role="group" or FB's toolbar)
    const actionContainer = postContainer.querySelector(selectors.actionContainer);
    
    // If we can't find a specific action container, we try to append to the post text element's parent,
    // but only if it's Twitter where we know the structure is more predictable.
    let appendTarget = actionContainer;
    
    // Fallback logic for Facebook (more tricky to find the right spot)
    if (!appendTarget && platform === 'facebook') {
        // For FB, try to find a more general footer/metadata area or the bottom of the article.
        appendTarget = postContainer.querySelector('div[role="article"] > div:last-child');
    }
     // If still no target, we skip adding the badge, as placement will be poor
    if (!appendTarget) {
        return;
    }


    const cached = getCachedResult(text);
    if (cached) {
        const badge = createWarningBadge(cached, cached.score);
        // Prepend badge to action bar on Facebook for better visibility, append on Twitter/fallback
        if (platform === 'facebook' && actionContainer) {
             actionContainer.insertBefore(badge, actionContainer.firstChild);
        } else {
             appendTarget.appendChild(badge);
        }
        return;
    }

    const loadingBadge = document.createElement('span');
    loadingBadge.className = 'sae-loading-badge';
    loadingBadge.style.cssText = `
        display: inline-block;
        padding: 4px 8px;
        font-size: 12px;
        color: #6366f1;
        margin-left: 8px;
        line-height: 1.5;
    `;
    loadingBadge.textContent = 'Checking...';
    
    // Inject the badge where it will be visible
    if (platform === 'facebook' && actionContainer) {
         actionContainer.insertBefore(loadingBadge, actionContainer.firstChild);
    } else {
         appendTarget.appendChild(loadingBadge);
    }


    try {
        const result = await checkAuthenticity(text);
        loadingBadge.remove();
        const badge = createWarningBadge(result, result.score);
        
        if (platform === 'facebook' && actionContainer) {
             actionContainer.insertBefore(badge, actionContainer.firstChild);
        } else {
             appendTarget.appendChild(badge);
        }
    } catch (error) {
        console.error(`Error processing ${platform} post:`, error);
        loadingBadge.textContent = 'Error';
        loadingBadge.style.color = '#ef4444';
    }
}

/**
 * Finds all relevant posts on the current page and processes them.
 */
async function findAndProcessPosts() {
    const platform = getCurrentPlatform();
    if (platform === 'unknown') return;

    const selectors = platformSelectors[platform];
    
    // Select the post text elements
    const postElements = document.querySelectorAll(selectors.postText);
    
    // Process a limited number of new posts to prevent slowdowns
    const postsToProcess = Array.from(postElements)
        .filter(el => {
            const container = el.closest(selectors.postContainer);
            return container && !processedPosts.has(container);
        })
        .slice(0, 10); // Process up to 10 new posts per run
    
    if (postsToProcess.length > 0) {
        console.log(`Found ${postsToProcess.length} new ${platform} posts to process.`);
    }

    // Process them sequentially to respect rate limits
    for (const postTextEl of postsToProcess) {
        await processSinglePost(postTextEl, platform);
    }
}

// ----------------------------------------------------
// 6. Observer Setup
// ----------------------------------------------------

const observer = new MutationObserver((mutations) => {
    // Check compose box frequently regardless of mutation
    monitorComposeBox();
    
    // Debounce the feed processing
    // NOTE: Changed from the old window.findAndProcessTweetsTimeout to the new name
    if (window.findAndProcessPostsTimeout) {
        clearTimeout(window.findAndProcessPostsTimeout);
    }
    window.findAndProcessPostsTimeout = setTimeout(findAndProcessPosts, 1000);
});

observer.observe(document.body, { 
    childList: true, 
    subtree: true, 
    characterData: true,
    attributes: true,
    attributeFilter: ['style', 'class']
});

// Fast polling for compose box (critical for pop-up composers)
setInterval(monitorComposeBox, 300);

// Attach direct event listeners to new composer elements that appear
function attachComposeListeners() {
    const platform = getCurrentPlatform();
    if (platform === 'unknown') return;
    
    const composeSelectors = platformSelectors[platform].composeBox.join(',');
    const composeBoxes = document.querySelectorAll(composeSelectors);
    
    composeBoxes.forEach(box => {
        if (!box.hasAttribute('data-sae-monitored')) {
            box.setAttribute('data-sae-monitored', 'true');
            console.log(`[${platform}] ✅ Attached listener to compose box`);
            
            box.addEventListener('input', () => monitorComposeBox(), { passive: true });
            box.addEventListener('paste', () => setTimeout(monitorComposeBox, 100), { passive: true });
            box.addEventListener('keyup', () => monitorComposeBox(), { passive: true });
        }
    });
}

setInterval(attachComposeListeners, 1000);

console.log(`🛡 Smart Authenticity Check loaded for ${getCurrentPlatform()}`);
console.log('✅ Feed monitoring active');
console.log('✅ Compose box monitoring active (compact inline indicators)');
findAndProcessPosts();
attachComposeListeners();
