// content.js

// --- 1. Utility function to get the correct icon/color from your App.jsx logic ---
const getResultStyles = (score) => {
    if (score >= 0.7) return { color: 'green-600', text: 'AUTHENTIC', emoji: '✅' };
    if (score <= 0.3) return { color: 'red-600', text: 'HIGHLY FAKE', emoji: '🚨' };
    return { color: 'orange-500', text: 'UNCERTAIN', emoji: '⚠️' };
};

// --- 2. Function to create and insert the warning UI ---
function injectWarning(tweetElement, score, features) {
    const { color, text, emoji } = getResultStyles(score);
    const scoreText = `${(score * 100).toFixed(1)}% Score`;

    // Simple HTML structure for the warning badge
    const warningHTML = `
        <div class="factcheck-badge" 
             style="background: rgba(255, 255, 255, 0.9); 
                    border: 1px solid var(--${color}); 
                    color: black;
                    padding: 4px 8px; 
                    margin-top: 5px; 
                    border-radius: 8px; 
                    display: inline-flex; 
                    align-items: center; 
                    font-size: 12px; 
                    font-weight: 600; 
                    box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
            <span style="color: var(--${color}); margin-right: 5px;">${emoji}</span>
            <span style="color: var(--${color});">${text}</span>
            <span style="margin-left: 8px; color: gray;">${scoreText}</span>
            <span class="factcheck-tooltip-trigger" style="margin-left: 10px; cursor: pointer; color: #4F46E5;">i</span>
            
            <div class="factcheck-tooltip" style="position: absolute; 
                top: 100%; left: 0; background: #374151; 
                color: white; padding: 10px; border-radius: 6px; 
                z-index: 100; opacity: 0; pointer-events: none; 
                transition: opacity 0.2s; white-space: nowrap;">
                <p>Features:</p>
                <ul>${features.map(f => `<li>- ${f}</li>`).join('')}</ul>
            </div>
        </div>
    `;

    // Find the best place to inject the badge (must be custom to Twitter's current DOM)
    // You'll need to inspect a tweet element to find a consistent container class
    const injectionPoint = tweetElement.querySelector('div[data-testid="tweetText"]'); 
    
    if (injectionPoint && !tweetElement.querySelector('.factcheck-badge')) {
        injectionPoint.insertAdjacentHTML('afterend', warningHTML);
        
        // Add hover listener for the tooltip (for XAI features)
        const badge = tweetElement.querySelector('.factcheck-badge');
        const trigger = tweetElement.querySelector('.factcheck-tooltip-trigger');
        const tooltip = tweetElement.querySelector('.factcheck-tooltip');
        
        if (trigger && tooltip) {
            trigger.addEventListener('mouseenter', () => {
                tooltip.style.opacity = '1';
                tooltip.style.pointerEvents = 'auto';
            });
            trigger.addEventListener('mouseleave', () => {
                tooltip.style.opacity = '0';
                tooltip.style.pointerEvents = 'none';
            });
        }
    }
}


// --- 3. Core function to process a single tweet ---
async function processTweet(tweetElement) {
    if (tweetElement.dataset.factChecked) return; // Prevent re-checking

    // DOM selectors are highly dependent on the current social media HTML structure (X/Twitter changes often)
    // Inspect the page to find the most stable text container
    const textElement = tweetElement.querySelector('div[data-testid="tweetText"]');
    if (!textElement) return;

    const tweetText = textElement.textContent.trim();
    if (!tweetText) return;

    tweetElement.dataset.factChecked = 'pending';

    // Send the tweet text to the background script
    chrome.runtime.sendMessage({ action: "analyzeTweet", tweetText: tweetText }, (response) => {
        if (chrome.runtime.lastError) {
            console.error("Error communicating with background script:", chrome.runtime.lastError.message);
            tweetElement.dataset.factChecked = 'failed';
            return;
        }

        if (response.success) {
            const { score, features } = response.data;
            injectWarning(tweetElement, score, features);
            tweetElement.dataset.factChecked = 'true';
        } else {
            console.error("API Analysis failed:", response.error);
            tweetElement.dataset.factChecked = 'failed';
        }
    });
}

// --- 4. MutationObserver Setup to detect new posts (Tweets/X Posts) ---
const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
        if (mutation.type === 'childList') {
            mutation.addedNodes.forEach((node) => {
                // Look for the main social media post container (often a complex div)
                // You must find the class/data-testid that represents a single tweet
                if (node.nodeType === 1 && node.matches('div[data-testid="cellInnerDiv"]')) {
                    // Check for nested tweets in the new node
                    const tweetContainers = node.querySelectorAll('article[data-testid="tweet"]');
                    tweetContainers.forEach(processTweet);
                }
            });
        }
    });
});

// Start observing the body for changes (new content loaded by scrolling/AJAX)
observer.observe(document.body, { childList: true, subtree: true });

// Initial scan for content already loaded on the page
document.querySelectorAll('article[data-testid="tweet"]').forEach(processTweet);