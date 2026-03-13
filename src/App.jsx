import React, { useState, useCallback, useEffect } from 'react';
import { 
    Loader2, Zap, CheckCircle, XCircle, AlertTriangle, Upload, User, TrendingUp, Cpu, Volume2, 
    LogOut, Mail, Lock, UserPlus 
} from 'lucide-react';

// --- Firebase Imports (Mandatory for Persistence/Community Features) ---
import { initializeApp } from 'firebase/app';
import { 
    getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged, 
    createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut 
} from 'firebase/auth';
import { getFirestore, collection, doc, setDoc, query, onSnapshot, serverTimestamp } from 'firebase/firestore';

// --- Global Firebase Configuration Variables ---
// Note: These variables are provided by the canvas environment.
const appId = typeof __app_id !== 'undefined' ? __app_id : 'default-factcheck-app';
let firebaseConfig = null; // Initialize as null to clearly detect if config is provided
let configError = null;

// FIX: Added robust try/catch for JSON.parse on firebaseConfig
try {
    if (typeof __firebase_config !== 'undefined') {
        firebaseConfig = JSON.parse(__firebase_config);
    } else {
        // This is the common path when running locally without the environment injecting the variable
        configError = "Environment config missing. Firebase features will be disabled.";
    }
} catch (e) {
    console.error("Error parsing __firebase_config:", e);
    configError = "Invalid Firebase configuration detected.";
}

const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : null;

// --- API Configuration ---
const GEMINI_MODEL = 'gemini-2.5-flash-preview-05-20';
// API_KEY is intentionally empty here as it's provided by the canvas environment.
const API_KEY = "AIzaSyBX_Ub4AXd5-wDsoNAJQPE0Bv_hN_iPJoI"; 
const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${API_KEY}`;

const RETRY_COUNT = 3;
const INITIAL_RETRY_DELAY = 1000;
const MAX_FILE_SIZE_MB = 5; // Set a practical limit for frontend processing

// Utility function for exponential backoff
const fetchWithRetry = async (url, options, retries = RETRY_COUNT) => {
    for (let i = 0; i < retries; i++) {
        try {
            const response = await fetch(url, options);
            if (!response.ok) {
                 // Check if it's a 4xx or 5xx error that isn't rate limit related, and throw immediately.
                if (response.status >= 400 && response.status !== 429) {
                    throw new Error(`HTTP error! status: ${response.status} - ${await response.text()}`);
                }
                // For rate limit (429) or other temporary server errors, retry.
                throw new Error(`Temporary server error: status ${response.status}`);
            }
            return response;
        } catch (error) {
            console.error(`Attempt ${i + 1} failed:`, error.message);
            if (i === retries - 1) throw error;
            const delay = INITIAL_RETRY_DELAY * Math.pow(2, i) + (Math.random() * 1000); // Add jitter
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
};

// Utility function to convert File to Base64 (required for multimodal API call)
const fileToBase64 = (file) => {
    return new Promise((resolve, reject) => {
        if (!file) return resolve(null);
        
        if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
            return reject(`File size exceeds the ${MAX_FILE_SIZE_MB}MB limit.`);
        }
        
        const reader = new FileReader();
        reader.onload = () => {
            const base64String = reader.result.split(',')[1];
            resolve({
                base64: base64String,
                mimeType: file.type
            });
        };
        reader.onerror = error => reject(error);
        reader.readAsDataURL(file);
    });
};

// JSON Schema for structured output from the LLM
const responseSchema = {
    type: "OBJECT",
    properties: {
        score: { 
            type: "NUMBER", 
            description: "The calculated authenticity score between 0.0 (fake) and 1.0 (authentic). 0.0 to 0.3 means high probability of fake, 0.7 to 1.0 means high probability of authentic, and 0.3 to 0.7 means uncertain." 
        },
        features: { 
            type: "ARRAY", 
            description: "A list of 3 to 5 key points explaining the classification, focusing on NLP/CV/Audio elements, source reliability, or deepfake artifacts.",
            items: { type: "STRING" }
        },
        realNews: { // New field for real news counter-narrative
            type: "STRING",
            description: "A concise, factually correct counter-narrative or related, verified information. Only required if score is less than or equal to 0.3 (HIGHLY FAKE)."
        }
    },
    propertyOrdering: ["score", "features", "realNews"]
};

// System Instruction to guide the LLM's persona and output
const systemInstruction = `You are the core analysis engine for the Smart Authenticity Ecosystem, simulating all requested detection features (NLP, CV for image/video, and Audio Deepfake detection). Your goal is to analyze the provided content (text/URL/media) and determine its authenticity (fake news/deepfake potential) across Indian regional languages (simulated).

1. Analyze text for sensationalism, logical fallacies, or source reliability issues (NLP check).
2. If an image or video is provided, simulate a Computer Vision (CV) model check for deepfake artifacts, visual inconsistencies, or manipulation.
3. If an audio file is provided, simulate a Fake Voice Detection check, analyzing features like unnatural pitch, missing frequency harmonics, or language-emotion consistency.
4. Output your analysis strictly as a JSON object adhering to the provided schema.
5. The 'score' must be a float between 0.0 (100% fake) and 1.0 (100% authentic).
6. The 'features' list must contain 3 to 5 concise strings explaining the score, explicitly mentioning simulated XAI (Explainable AI) findings.
7. **Crucial Rule for Counter-Narrative:** If the content is classified as 'HIGHLY FAKE' (score <= 0.3), you **must** also generate a 'realNews' field in the JSON with a concise, factually correct counter-narrative or related information to combat the fake news.`;

// Utility to get result presentation data
const getResultStyles = (score) => {
    if (score >= 0.7) return { icon: CheckCircle, color: 'text-emerald-600', text: 'AUTHENTIC', bgColorClass: 'authentic', barColorClass: 'authentic-bar', iconColor: '#059669' };
    if (score <= 0.3) return { icon: XCircle, color: 'text-rose-600', text: 'HIGHLY FAKE', bgColorClass: 'fake', barColorClass: 'fake-bar', iconColor: '#e11d48' };
    return { icon: AlertTriangle, color: 'text-amber-500', text: 'UNCERTAIN', bgColorClass: 'uncertain', barColorClass: 'uncertain-bar', iconColor: '#f59e0b' };
};

// --- CSS INJECTION START (Using the provided styles and adding new ones) ---
const appStyles = `
/* Custom CSS based on the Tailwind classes previously used in App.jsx.
  This file includes all necessary styling, layout, shadows, colors, 
  and media queries for responsiveness.
*/

/* --- Base Styles & Reset --- */
* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

html, body, #root {
  height: 100%;
}

body {
  /* min-h-screen bg-gray-100 font-['Inter'] */
  min-height: 100vh;
  background-color: #f3f4f6; /* bg-gray-100 */
  font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

/* --- Utility Classes (Color helpers) --- */
.text-gray-800 { color: #1f2937; } 
.text-emerald-600 { color: #059669; } 
.text-yellow-600 { color: #d97706; } 
.text-rose-600 { color: #e11d48; } 
.text-amber-500 { color: #f59e0b; } 

/* --- Main Layout --- */
.app-main {
  /* p-4 sm:p-8 */
  padding: 1rem;
}

.app-content {
  /* max-w-4xl mx-auto space-y-8 */
  max-width: 896px; /* max-w-4xl */
  margin-left: auto;
  margin-right: auto;
  display: flex;
  flex-direction: column;
  gap: 2rem; /* space-y-8 */
}

@media (min-width: 640px) {
  .app-main {
    padding: 2rem; /* sm:p-8 */
  }
}

/* --- Reusable Card Styles --- */
.component-card {
  /* bg-white rounded-xl shadow-2xl */
  background-color: white;
  border-radius: 0.75rem; /* rounded-xl */
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25); /* shadow-2xl */
}

/* --- Header Styling --- */
.header-card {
  text-align: center;
  padding: 2rem;
  position: relative; /* For positioning the Auth component */
}

.header-card h1 {
  /* text-4xl font-extrabold text-gray-900 */
  font-size: 2.25rem; /* text-4xl */
  font-weight: 800; /* font-extrabold */
  color: #1f2937; /* text-gray-900 */
  margin-top: 0;
  margin-bottom: 0;
}

.header-card p {
  /* text-gray-500 mt-2 */
  color: #6b7280; /* text-gray-500 */
  margin-top: 0.5rem;
}

.header-icon {
  /* w-10 h-10 text-indigo-600 mx-auto mb-2 */
  width: 2.5rem;
  height: 2.5rem;
  color: #4f46e5; /* text-indigo-600 */
  margin-left: auto;
  margin-right: auto;
  margin-bottom: 0.5rem;
  display: block;
}


/* --- Dashboard (Unified Dashboard) --- */
.dashboard-card {
  /* p-6 bg-gray-50 rounded-xl shadow-inner border border-gray-200 */
  padding: 1.5rem;
  background-color: #f9fafb; /* bg-gray-50 */
  border-radius: 0.75rem;
  box-shadow: inset 0 2px 4px 0 rgba(0, 0, 0, 0.06); /* shadow-inner */
  border: 1px solid #e5e7eb; /* border-gray-200 */
}

.dashboard-card-h2 {
  /* text-xl font-bold text-gray-800 mb-4 flex items-center */
  font-size: 1.25rem;
  font-weight: 700;
  color: #374151; /* text-gray-800 */
  margin-bottom: 1rem;
  display: flex;
  align-items: center;
}

.dashboard-h3 {
  /* text-lg font-semibold text-gray-700 mb-3 */
  font-size: 1.125rem;
  font-weight: 600;
  color: #374151; /* text-gray-700 */
  margin-top: 1.5rem;
  margin-bottom: 0.75rem;
}

.dashboard-icon {
  /* w-5 h-5 mr-2 text-indigo-600 */
  width: 1.25rem;
  height: 1.25rem;
  margin-right: 0.5rem;
  color: #4f46e5;
}

.dashboard-grid {
  /* grid grid-cols-1 md:grid-cols-3 gap-4 mb-6 */
  display: grid;
  grid-template-columns: 1fr;
  gap: 1rem;
  margin-bottom: 1.5rem;
}

@media (min-width: 768px) {
  .dashboard-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.stat-box {
  /* p-3 bg-white rounded-lg shadow-md border-l-4 */
  padding: 0.75rem;
  background-color: white;
  border-radius: 0.5rem;
  box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
  border-left-width: 4px;
}

.stat-box.indigo { border-color: #6366f1; }
.stat-box.emerald { border-color: #10b981; }
.stat-box.yellow { border-color: #f59e0b; }

.stat-box p:first-child {
  /* text-sm font-medium text-gray-500 */
  font-size: 0.875rem;
  font-weight: 500;
  color: #6b7280;
}

.stat-value-text {
  /* font-mono text-xs break-all mt-1 text-gray-800 */
  font-family: monospace;
  font-size: 0.75rem;
  word-break: break-all;
  margin-top: 0.25rem;
}

.stat-value-large {
  /* text-2xl font-bold */
  font-size: 1.5rem;
  font-weight: 700;
  margin-top: 0.25rem;
}

/* Community List */
.community-list {
  /* space-y-2 */
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.community-item {
  /* flex items-center justify-between p-2 text-sm bg-white rounded-md border border-gray-100 shadow-sm */
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.5rem;
  font-size: 0.875rem;
  background-color: white;
  border-radius: 0.375rem;
  border: 1px solid #f3f4f6;
  box-shadow: 0 1px 2px 0 rgba(0, 0, 0, 0.05);
}

.community-snippet {
  /* truncate text-gray-700 font-medium */
  color: #374151;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 70%; 
}

.community-verdict {
    /* font-bold */
    font-weight: 700;
    flex-shrink: 0;
}

.community-empty {
  /* text-center text-gray-500 italic */
  text-align: center;
  color: #6b7280;
  font-style: italic;
  padding: 0.5rem;
}

/* --- Input Section --- */
.input-section {
  /* bg-white rounded-xl shadow-2xl p-6 sm:p-10 */
  padding: 1.5rem;
}
@media (min-width: 640px) {
    .input-section { padding: 2.5rem; }
}

.input-section h2 {
    /* text-2xl font-bold text-gray-800 mb-4 */
    font-size: 1.5rem;
    font-weight: 700;
    color: #1f2937;
    margin-bottom: 1rem;
}

.input-group {
  /* space-y-4 */
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.input-field {
  /* w-full p-4 border-2 border-indigo-200 rounded-xl focus:border-indigo-500 focus:ring-indigo-500 transition duration-150 shadow-inner resize-none */
  width: 100%;
  padding: 1rem;
  border: 2px solid #e0e7ff; /* border-indigo-200 */
  border-radius: 0.75rem;
  box-shadow: inset 0 2px 4px 0 rgba(0, 0, 0, 0.06);
  resize: none;
  transition: all 0.15s ease-in-out;
  outline: none;
  font-family: inherit;
}

.input-field:focus {
  border-color: #6366f1; /* focus:border-indigo-500 */
  box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.5); /* focus:ring-indigo-500 */
}

.flex-row-controls {
    /* flex flex-col sm:flex-row gap-4 */
    display: flex;
    flex-direction: column;
    gap: 1rem;
}
@media (min-width: 640px) {
    .flex-row-controls {
        flex-direction: row;
    }
}

/* File Upload Label */
.upload-label {
    /* flex-1 w-full flex items-center justify-center py-3 px-6 text-lg font-semibold rounded-xl transition duration-300 transform */
    flex: 1;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.75rem 1.5rem;
    font-size: 1.125rem;
    font-weight: 600;
    border-radius: 0.75rem;
    transition: all 0.3s;
    cursor: pointer;
    box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.1);
}

.upload-label.active {
    /* bg-indigo-100 hover:bg-indigo-200 text-indigo-700 cursor-pointer shadow-md */
    background-color: #e0e7ff; /* bg-indigo-100 */
    color: #4338ca; /* text-indigo-700 */
}
.upload-label.active:hover {
    background-color: #c7d2fe; /* hover:bg-indigo-200 */
}

.upload-label.disabled {
    /* bg-gray-200 text-gray-500 */
    background-color: #e5e7eb;
    color: #6b7280;
    cursor: not-allowed;
}

.upload-icon, .upload-icon-media {
    /* w-5 h-5 mr-3 */
    width: 1.25rem;
    height: 1.25rem;
    margin-right: 0.75rem;
}

.hidden-input {
    /* hidden */
    display: none;
}

/* Clear File Button */
.clear-file-btn {
    /* w-full sm:w-auto py-3 px-6 text-sm font-semibold rounded-xl transition duration-300 bg-red-100 hover:bg-red-200 text-red-700 shadow-md */
    width: 100%;
    padding: 0.75rem 1.5rem;
    font-size: 0.875rem;
    font-weight: 600;
    border-radius: 0.75rem;
    transition: all 0.3s;
    background-color: #fee2e2; /* bg-red-100 */
    color: #b91c1c; /* text-red-700 */
    box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.1);
    border: none;
    cursor: pointer;
}
@media (min-width: 640px) {
    .clear-file-btn { width: auto; }
}

.clear-file-btn:hover:not(:disabled) {
    background-color: #fecaca; /* hover:bg-red-200 */
}

/* Submit Button */
.submit-button {
    /* w-full py-4 px-6 text-xl font-extrabold rounded-xl transition duration-300 transform */
    width: 100%;
    padding: 1rem 1.5rem;
    font-size: 1.25rem;
    font-weight: 800;
    border-radius: 0.75rem;
    transition: all 0.3s;
    color: white;
    display: flex;
    align-items: center;
    justify-content: center;
    border: none;
    cursor: pointer;
    box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1); /* shadow-xl */
}

.submit-button.active {
    /* bg-indigo-600 hover:bg-indigo-700 shadow-xl hover:shadow-2xl */
    background-color: #4f46e5;
}

.submit-button.active:hover {
    background-color: #4338ca; /* hover:bg-indigo-700 */
    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25); /* hover:shadow-2xl */
}

.submit-button.disabled {
    /* bg-indigo-400 cursor-not-allowed */
    background-color: #818cf8;
    cursor: not-allowed;
    box-shadow: none;
}

.submit-spinner {
    /* w-6 h-6 mr-3 animate-spin */
    width: 1.5rem;
    height: 1.5rem;
    margin-right: 0.75rem;
    animation: spin 1s linear infinite;
}

@keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
}

/* Error Display */
.error-message {
    /* mt-6 p-4 bg-rose-100 border border-rose-400 text-rose-700 rounded-xl text-center font-medium shadow-md */
    margin-top: 1.5rem;
    padding: 1rem;
    background-color: #ffe4e6; /* bg-rose-100 */
    border: 1px solid #f87171; /* border-rose-400 */
    color: #be123c; /* text-rose-700 */
    border-radius: 0.75rem;
    text-align: center;
    font-weight: 500;
    box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
}

/* --- Result Report Section --- */
.result-report {
    /* relative overflow-hidden bg-white/90 backdrop-blur-lg border border-gray-200 rounded-2xl shadow-[0_8px_30px_rgba(0,0,0,0.15)] p-10 transition-all duration-500 hover:shadow-[0_12px_40px_rgba(99,102,241,0.3)] */
    position: relative;
    overflow: hidden;
    background-color: rgba(255, 255, 255, 0.9); /* bg-white/90 */
    backdrop-filter: blur(12px); /* backdrop-blur-lg */
    border: 1px solid #e5e7eb;
    border-radius: 1rem; /* rounded-2xl */
    box-shadow: 0 8px 30px rgba(0,0,0,0.15);
    padding: 2.5rem;
    transition: all 0.5s;
}

.result-report:hover {
    box-shadow: 0 12px 40px rgba(99,102,241,0.3); /* hover:shadow */
}

.report-header {
    /* text-3xl font-extrabold mb-6 text-gray-800 flex items-center */
    font-size: 1.875rem;
    font-weight: 800;
    margin-bottom: 1.5rem;
    color: #1f2937;
    display: flex;
    align-items: center;
}

.report-icon {
    /* w-9 h-9 mr-3 */
    width: 2.25rem;
    height: 2.25rem;
    margin-right: 0.75rem;
}

.report-title-text {
    /* bg-gradient-to-r from-indigo-600 to-fuchsia-500 bg-clip-text text-transparent */
    background: linear-gradient(to right, #4f46e5, #d946ef); /* from-indigo-600 to-fuchsia-500 */
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
}

/* Verdict Box */
.verdict-box {
    /* flex flex-col sm:flex-row justify-between items-center p-5 rounded-xl mb-8 border-l-8 border-indigo-500 shadow-inner */
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    align-items: flex-start;
    padding: 1.25rem;
    border-radius: 0.75rem;
    margin-bottom: 2rem;
    border-left: 8px solid #6366f1; /* border-l-8 border-indigo-500 */
    box-shadow: inset 0 2px 4px 0 rgba(0, 0, 0, 0.06);
}
@media (min-width: 640px) {
    .verdict-box {
        flex-direction: row;
        align-items: center;
    }
}

.verdict-box.authentic { background-color: #ecfdf5; } /* bg-emerald-50 */
.verdict-box.fake { background-color: #fff1f2; } /* bg-rose-50 */
.verdict-box.uncertain { background-color: #fffdf2; } /* bg-amber-50 */

.verdict-label {
    /* text-xl font-medium text-gray-800 */
    font-size: 1.25rem;
    font-weight: 500;
    color: #1f2937;
    margin-bottom: 0.5rem;
}
@media (min-width: 640px) {
    .verdict-label { margin-bottom: 0; }
}

.verdict-text {
    /* text-3xl font-extrabold drop-shadow-sm */
    font-size: 1.875rem;
    font-weight: 800;
    filter: drop-shadow(0 1px 1px rgba(0,0,0,0.05));
}


/* Probability Meter */
.meter-section { margin-bottom: 2.5rem; }

.meter-section h3 {
    /* text-xl font-semibold text-gray-900 mb-3 */
    font-size: 1.25rem;
    font-weight: 600;
    color: #111827;
    margin-bottom: 0.75rem;
}

.progress-bar-container {
    /* relative w-full bg-gray-200 rounded-full h-5 overflow-hidden shadow-inner */
    position: relative;
    width: 100%;
    background-color: #e5e7eb;
    border-radius: 9999px; /* rounded-full */
    height: 1.25rem; /* h-5 */
    overflow: hidden;
    box-shadow: inset 0 2px 4px 0 rgba(0, 0, 0, 0.06);
}

.progress-bar {
    /* h-5 rounded-full transition-all duration-1000 ease-out */
    height: 1.25rem;
    border-radius: 9999px;
    transition: width 1s ease-out;
    position: relative;
}

.progress-bar.authentic-bar { background-color: #059669; } /* bg-emerald-600 */
.progress-bar.fake-bar { background-color: #e11d48; } /* bg-rose-600 */
.progress-bar.uncertain-bar { background-color: #f59e0b; } /* bg-amber-500 */

.progress-bar-pulse {
    /* absolute inset-0 bg-gradient-to-r from-white/10 to-white/30 animate-pulse */
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    background: linear-gradient(to right, rgba(255, 255, 255, 0.1), rgba(255, 255, 255, 0.3));
    animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}
@keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.5; }
}

.meter-confidence {
    /* text-right text-base font-bold text-gray-700 mt-3 */
    text-align: right;
    font-size: 1rem;
    font-weight: 700;
    color: #374151;
    margin-top: 0.75rem;
}

/* Findings List */
.findings-container {
    /* relative-custom */
    position: relative;
}

.findings-header {
    /* text-2xl font-bold text-gray-900 mb-5 flex items-center */
    font-size: 1.5rem;
    font-weight: 700;
    color: #111827;
    margin-bottom: 1.25rem;
    display: flex;
    align-items: center;
}

.findings-icon {
    /* w-6 h-6 mr-2 text-indigo-600 */
    width: 1.5rem;
    height: 1.5rem;
    margin-right: 0.5rem;
    color: #4f46e5;
}

.findings-list {
    /* grid sm:grid-cols-2 gap-5 */
    display: grid;
    grid-template-columns: 1fr;
    gap: 1.25rem;
}

@media (min-width: 640px) {
    .findings-list {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}

.finding-item {
    /* flex items-start p-4 bg-gradient-to-r from-indigo-50 via-white to-indigo-100 rounded-xl border border-indigo-100 shadow-sm hover:shadow-md transition-all duration-300 */
    display: flex;
    align-items: flex-start;
    padding: 1rem;
    background: linear-gradient(to right, #eef2ff, white, #e0e7ff);
    border-radius: 0.75rem;
    border: 1px solid #e0e7ff;
    box-shadow: 0 1px 2px 0 rgba(0, 0, 0, 0.05);
    transition: all 0.3s;
}

.finding-item:hover {
    box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
}

.finding-icon {
    /* w-6 h-6 text-indigo-600 mt-1 mr-3 flex-shrink-0 */
    width: 1.5rem;
    height: 1.5rem;
    color: #4f46e5;
    margin-top: 0.25rem;
    margin-right: 0.75rem;
    flex-shrink: 0;
}

.finding-text {
    /* text-gray-800 font-medium */
    color: #1f2937;
    font-weight: 500;
}

.finding-subtitle {
    /* text-xs text-gray-500 ml-2 italic */
    font-size: 0.75rem;
    color: #6b7280;
    margin-left: 0.5rem;
    font-style: italic;
}

/* Real News Section */
.real-news-box {
    /* mt-6 p-5 bg-emerald-50 border-l-4 border-emerald-500 rounded-xl shadow-md */
    margin-top: 1.5rem;
    padding: 1.25rem;
    background-color: #f0fff4; /* light green background */
    border-left: 4px solid #059669; /* emerald border */
    border-radius: 0.75rem;
    box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
}

.real-news-header {
    /* text-lg font-bold text-emerald-700 mb-2 flex items-center */
    font-size: 1.125rem;
    font-weight: 700;
    color: #047857; /* darker emerald text */
    margin-bottom: 0.5rem;
    display: flex;
    align-items: center;
}

.real-news-text {
    /* text-gray-700 leading-relaxed */
    color: #374151;
    line-height: 1.625;
}

/* Auth Component Specific Styles */
.auth-panel {
    /* absolute top-5 right-5 flex space-x-2 */
    position: absolute;
    top: 1.25rem;
    right: 1.25rem;
    display: flex;
    gap: 0.5rem;
    z-index: 10;
}

.auth-btn, .logout-btn {
    /* px-3 py-1 text-sm font-semibold rounded-lg transition duration-150 shadow-md */
    padding: 0.25rem 0.75rem;
    font-size: 0.875rem;
    font-weight: 600;
    border-radius: 0.5rem;
    transition: all 0.15s;
    border: none;
    cursor: pointer;
    box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.1);
}

.auth-btn {
    /* bg-indigo-500 text-white hover:bg-indigo-600 */
    background-color: #6366f1;
    color: white;
}

.auth-btn:hover {
    background-color: #4f46e5;
}

.logout-btn {
    /* bg-red-500 text-white hover:bg-red-600 flex items-center */
    background-color: #ef4444;
    color: white;
    display: flex;
    align-items: center;
}

.logout-btn:hover {
    background-color: #dc2626;
}

.user-email-text {
    /* text-sm font-medium text-gray-600 mr-2 flex items-center */
    font-size: 0.875rem;
    font-weight: 500;
    color: #4b5563;
    margin-right: 0.5rem;
    display: flex;
    align-items: center;
}

/* Modal Styling */
.modal-overlay {
    /* fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 */
    position: fixed;
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    background-color: rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 50;
}

.modal-content {
    /* bg-white p-6 rounded-2xl shadow-2xl w-full max-w-md transform transition-all duration-300 scale-100 */
    background-color: white;
    padding: 1.5rem;
    border-radius: 1rem;
    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25);
    width: 90%;
    max-width: 28rem;
    transform: scale(1);
    transition: all 0.3s;
}

.modal-title {
    /* text-2xl font-bold text-gray-900 mb-4 flex items-center justify-center */
    font-size: 1.5rem;
    font-weight: 700;
    color: #111827;
    margin-bottom: 1rem;
    display: flex;
    align-items: center;
    justify-content: center;
}

.modal-input {
    /* w-full p-3 border border-gray-300 rounded-lg mb-3 focus:ring-indigo-500 focus:border-indigo-500 */
    width: 100%;
    padding: 0.75rem;
    border: 1px solid #d1d5db;
    border-radius: 0.5rem;
    margin-bottom: 0.75rem;
    transition: all 0.15s;
    outline: none;
}

.modal-input:focus {
    border-color: #6366f1;
    box-shadow: 0 0 0 1px #6366f1;
}

.modal-btn-group {
    /* flex justify-end space-x-3 mt-4 */
    display: flex;
    justify-content: flex-end;
    gap: 0.75rem;
    margin-top: 1rem;
}

.modal-auth-toggle {
    /* text-sm text-indigo-600 hover:text-indigo-800 cursor-pointer text-center mt-3 */
    font-size: 0.875rem;
    color: #4f46e5;
    text-align: center;
    margin-top: 0.75rem;
    cursor: pointer;
    display: block;
}

.modal-error {
    /* text-sm text-red-600 mt-2 text-center */
    font-size: 0.875rem;
    color: #dc2626;
    margin-top: 0.5rem;
    text-align: center;
}

/* Footer */
.app-footer {
    /* text-center text-sm text-gray-500 p-4 */
    text-align: center;
    font-size: 0.875rem;
    color: #6b7280;
    padding: 1rem;
}

.app-footer p {
    margin: 0;
}
`;
// --- CSS INJECTION END ---

// --- Authentication Modal Component ---
const AuthModal = ({ isOpen, onClose, auth }) => {
    const [isLoginMode, setIsLoginMode] = useState(true);
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [authError, setAuthError] = useState(null);
    const [loading, setLoading] = useState(false);

    // Prevent rendering if auth is not initialized
    if (!isOpen || !auth) return null;

    const handleAuthAction = async (e) => {
        e.preventDefault();
        setLoading(true);
        setAuthError(null);

        try {
            if (isLoginMode) {
                await signInWithEmailAndPassword(auth, email, password);
            } else {
                await createUserWithEmailAndPassword(auth, email, password);
            }
            onClose(); // Close modal on success
        } catch (error) {
            console.error("Auth error:", error);
            // Translate Firebase error codes to user-friendly messages
            let message = "An unknown error occurred.";
            if (error.code === 'auth/invalid-email') message = "Invalid email format.";
            else if (error.code === 'auth/wrong-password') message = "Invalid credentials. Please try again.";
            else if (error.code === 'auth/user-not-found') message = "No account found with this email.";
            else if (error.code === 'auth/email-already-in-use') message = "This email is already registered.";
            else if (error.code === 'auth/weak-password') message = "Password must be at least 6 characters.";
            else if (error.code === 'auth/network-request-failed') message = "Network error. Check your connection.";
            setAuthError(message);
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="modal-overlay">
            <div className="modal-content">
                <h3 className="modal-title">
                    {isLoginMode ? <Mail className="w-5 h-5 mr-2 text-indigo-600" /> : <UserPlus className="w-5 h-5 mr-2 text-indigo-600" />}
                    {isLoginMode ? 'Login to Account' : 'Create New Account'}
                </h3>
                
                <form onSubmit={handleAuthAction}>
                    <input
                        type="email"
                        className="modal-input"
                        placeholder="Email Address"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        required
                        disabled={loading}
                    />
                    <input
                        type="password"
                        className="modal-input"
                        placeholder="Password (min 6 chars)"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        required
                        disabled={loading}
                    />

                    {authError && <p className="modal-error">{authError}</p>}

                    <div className="modal-btn-group">
                        <button
                            type="button"
                            className="clear-file-btn"
                            onClick={onClose}
                            disabled={loading}
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            className={`submit-button w-auto px-6 py-3 text-base ${loading ? 'disabled' : 'active'}`}
                            disabled={loading}
                        >
                            {loading && <Loader2 className="submit-spinner" />}
                            {isLoginMode ? 'Login' : 'Sign Up'}
                        </button>
                    </div>
                </form>

                <span 
                    className="modal-auth-toggle"
                    onClick={() => { setIsLoginMode(!isLoginMode); setAuthError(null); }}
                >
                    {isLoginMode ? 'Need an account? Sign Up' : 'Already have an account? Login'}
                </span>
            </div>
        </div>
    );
};


// --- Main Application Component ---
const App = () => {
    // --- State Management ---
    const [input, setInput] = useState('');
    const [file, setFile] = useState(null);
    const [loading, setLoading] = useState(false);
    const [result, setResult] = useState(null);
    const [error, setError] = useState(configError || null); // Initialize global error with config error

    // --- Firebase/User State ---
    const [app, setApp] = useState(null);
    const [db, setDb] = useState(null);
    const [auth, setAuth] = useState(null);
    const [user, setUser] = useState(null); // Firebase User object (authenticated)
    const [userId, setUserId] = useState(null);
    const [isAuthReady, setIsAuthReady] = useState(false);
    const [communitySubmissions, setCommunitySubmissions] = useState([]);
    const [userStats, setUserStats] = useState({ verified: 0, trustScore: 100 });
    const [showAuthModal, setShowAuthModal] = useState(false);


    // --- Firebase Initialization and Auth ---
    useEffect(() => {
        // If config parsing failed globally, skip initialization
        if (configError) {
            console.error("Skipping Firebase initialization due to configuration error.");
            setError(`Firebase initialization failed: ${configError}`);
            setIsAuthReady(true);
            // Set anonymous/fallback user ID for local mode
            setUserId(crypto.randomUUID()); 
            return;
        }

        try {
            // Check if firebaseConfig is actually usable (non-null and has keys)
            if (!firebaseConfig || Object.keys(firebaseConfig).length === 0) {
                 throw new Error("Firebase configuration object is empty.");
            }

            const firebaseApp = initializeApp(firebaseConfig);
            const firestore = getFirestore(firebaseApp);
            const firebaseAuth = getAuth(firebaseApp);
            
            setApp(firebaseApp);
            setDb(firestore);
            setAuth(firebaseAuth);

            // Clear any prior initialization error if successful
            setError(null);

            const authListener = onAuthStateChanged(firebaseAuth, async (currentUser) => {
                if (currentUser) {
                    setUser(currentUser);
                    setUserId(currentUser.uid);
                } else {
                    // Try to sign in using the provided custom token first
                    if (initialAuthToken) {
                        try {
                            const userCred = await signInWithCustomToken(firebaseAuth, initialAuthToken);
                            setUser(userCred.user);
                            setUserId(userCred.user.uid);
                        } catch (e) {
                            console.warn("Custom token sign-in failed, proceeding with anonymous.", e);
                            await signInAnonymously(firebaseAuth);
                        }
                    } else {
                        // Fallback to anonymous sign-in
                        await signInAnonymously(firebaseAuth);
                    }
                    // After fallbacks, ensure user and userId are set (either real or anonymous)
                    const finalUser = firebaseAuth.currentUser;
                    setUser(finalUser);
                    // Use UID for authenticated users, or a random ID for anonymous fallback
                    setUserId(finalUser?.uid || crypto.randomUUID()); 
                }
                setIsAuthReady(true);
            });

            return () => authListener();
        } catch (e) {
            console.error("Firebase init failed:", e);
            // Set the error state based on the failure
            setError(`Firebase initialization failed. Community features disabled. (${e.message})`);
            setIsAuthReady(true);
            // Set anonymous/fallback user ID for local mode
            setUserId(crypto.randomUUID());
        }
    }, []);

    const handleLogout = async () => {
        if (auth) {
            await signOut(auth);
            // After sign out, the onAuthStateChanged listener will fire and handle the anonymous sign-in
            setResult(null);
        }
    };


    // --- Firestore Listeners (Community & User Stats) ---
    useEffect(() => {
        // Only run if DB and auth are ready AND available
        if (!db || !isAuthReady || !userId) return;

        // 1. Listen to Community Submissions (Public Data for Trend Insights)
        const communityCollectionRef = collection(db, `artifacts/${appId}/public/data/communitySubmissions`);
        const communityQuery = query(communityCollectionRef);

        const unsubscribeCommunity = onSnapshot(communityQuery, (snapshot) => {
            let submissions = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
            // Client-side sort by timestamp to avoid requiring indices
            submissions.sort((a, b) => (b.timestamp?.toMillis() || 0) - (a.timestamp?.toMillis() || 0));
            setCommunitySubmissions(submissions.slice(0, 5)); // Show top 5 recent submissions

            // Simple Trend Insight simulation (based on current 10 submissions)
            const totalVerified = submissions.filter(s => s.userId === userId).length;
            
            setUserStats(prev => ({
                ...prev,
                verified: totalVerified,
                // Trust score simplified: 100 + (total verified / 10)
                trustScore: 100 + Math.floor(totalVerified / 10)
            }));
            
        }, (error) => {
            console.error("Error listening to community data:", error);
            // Do not override main initialization error, but log stream error
        });

        return () => unsubscribeCommunity();
    }, [db, isAuthReady, userId]);


    // --- Core FactCheck Logic ---
    const handleSubmit = useCallback(async () => {
        if (!input.trim() && !file) {
            setError("Please provide text/a link OR upload a file to analyze.");
            return;
        }

        setLoading(true);
        setResult(null);
        setError(null);

        let base64Data = null;
        let mimeType = null;
        let userQuery = `Analyze the following content for authenticity, simulating deepfake and regional language checks.`;
        let contentParts = [];

        try {
            // 1. Handle file upload and Base64 conversion
            if (file) {
                const base64Info = await fileToBase64(file);
                base64Data = base64Info.base64;
                mimeType = base64Info.mimeType;

                contentParts.push({
                    inlineData: { data: base64Data, mimeType: mimeType }
                });

                if (mimeType.startsWith('audio/')) {
                    userQuery += ` A high-quality audio file (Type: ${mimeType}, Name: ${file.name}) was provided. Perform a simulated Fake Voice Detection analysis (MFCC/Spectrogram analysis) to determine voice authenticity.`;
                } else if (mimeType.startsWith('image/') || mimeType.startsWith('video/')) {
                    userQuery += ` A media file (Type: ${mimeType}, Name: ${file.name}) was provided. Perform a simulated CV check for deepfake/manipulation evidence. Focus on XAI visualization findings.`;
                } else {
                    userQuery += ` An unsupported media file (Type: ${mimeType}) was provided. Focus on the text analysis.`;
                }
            }

            // 2. Add the text input part
            const textPart = input.trim().substring(0, 5000);
            if (textPart) {
                userQuery += `\n\nText Content to Analyze (Simulate regional Indian language check):\n${textPart}`;
            }

            contentParts.push({ text: userQuery });

            const payload = {
                contents: [{ parts: contentParts }],
                systemInstruction: { parts: [{ text: systemInstruction }] },
                generationConfig: {
                    responseMimeType: "application/json",
                    responseSchema: responseSchema
                }
            };

            // 3. API Call with Retry Logic
            const response = await fetchWithRetry(API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            
            const apiResult = await response.json();
            const jsonText = apiResult?.candidates?.[0]?.content?.parts?.[0]?.text;
            
            if (!jsonText) {
                console.error("API Response:", apiResult);
                throw new Error("Received empty or malformed response from the analysis engine.");
            }
            
            // 4. Parse and Validate Result
            const parsedData = JSON.parse(jsonText);
            
            if (typeof parsedData.score === 'number' && Array.isArray(parsedData.features)) {
                setResult(parsedData);
                // Only attempt to save if the DB is available
                if (db) {
                    await saveSubmission(parsedData, textPart, file);
                }
            } else {
                console.error("Parsed data invalid:", parsedData);
                throw new Error("Parsed JSON structure is invalid. Check score or features format.");
            }

        } catch (err) {
            console.error("Analysis Failed:", err);
            setError(`Analysis failed: ${err.message || "The API may be unavailable or returned invalid data."}`);
            setResult({
                score: 0.5, 
                features: [`System Error: Analysis could not be completed due to a connection or parsing failure. (${err.message || 'Unknown error'})`],
                realNews: null
            });
        } finally {
            setLoading(false);
        }
    }, [input, file, db, userId]);

    // --- Function to Save Submission to Community Fact-Check Mode (Firestore) ---
    const saveSubmission = async (data, text, file) => {
        if (!db || !userId) {
            console.warn("Skipping Firestore save: DB or User ID not available.");
            return;
        }

        try {
            const submissionRef = doc(collection(db, `artifacts/${appId}/public/data/communitySubmissions`));
            await setDoc(submissionRef, {
                score: data.score,
                inputSnippet: text.length > 50 ? text.substring(0, 50) + '...' : text || 'Media Content',
                fileType: file ? file.type : 'text/url',
                userId: userId,
                timestamp: serverTimestamp(),
            });
        } catch (e) {
            console.error("Error saving submission to Firestore:", e);
        }
    };


    // --- Render Component ---
    const resultMeta = result ? getResultStyles(result.score) : null;
    const isHighlyFake = result?.score <= 0.3;

    const Dashboard = () => (
        <div className="dashboard-card">
            <h2 className="dashboard-card-h2">
                <TrendingUp className="dashboard-icon" /> Unified Dashboard & Community Insights
            </h2>
            <div className="dashboard-grid">
                <div className="stat-box indigo">
                    <p>Current User (Public ID)</p>
                    <p className="stat-value-text text-gray-800">{userId || "Authenticating..."}</p>
                </div>
                <div className="stat-box emerald">
                    <p>Verified Content</p>
                    <p className="stat-value-large text-emerald-600">{userStats.verified}</p>
                </div>
                <div className="stat-box yellow">
                    <p>Trust Score (Gamification)</p>
                    <p className="stat-value-large text-yellow-600">{userStats.trustScore}</p>
                </div>
            </div>
            
            <h3 className="dashboard-h3">Trending Fact-Checks (Community Submissions)</h3>
            <ul className="community-list">
                {communitySubmissions.length > 0 ? communitySubmissions.map((sub) => (
                    <li key={sub.id} className="community-item">
                        <span className="community-snippet">
                            [{sub.fileType.split('/')[0].toUpperCase()}] {sub.inputSnippet}
                        </span>
                        <span className={`community-verdict ${getResultStyles(sub.score).color}`}>
                            {getResultStyles(sub.score).text}
                        </span>
                    </li>
                )) : (
                    <li className="community-empty">No recent community submissions found. Be the first!</li>
                )}
            </ul>
        </div>
    );

    const AuthControl = () => (
        <div className="auth-panel">
            {user && user.email ? (
                <>
                    <span className="user-email-text">
                        <User className="w-4 h-4 mr-1" />
                        {user.email}
                    </span>
                    <button 
                        onClick={handleLogout} 
                        className="logout-btn"
                        title="Log Out"
                    >
                        <LogOut className="w-4 h-4 mr-1" />
                        Logout
                    </button>
                </>
            ) : (
                <>
                    <button 
                        onClick={() => setShowAuthModal(true)} 
                        className="auth-btn"
                        title="Login or Sign Up"
                        disabled={!db} // Disable if Firebase/Auth isn't properly initialized
                    >
                        <User className="w-4 h-4 mr-1" />
                        Login / Register
                    </button>
                </>
            )}
        </div>
    );

    return (
        <>
            <style dangerouslySetInnerHTML={{ __html: appStyles }} />
            <div className="app-main">
                {auth && <AuthModal isOpen={showAuthModal} onClose={() => setShowAuthModal(false)} auth={auth} />}

                <div className="app-content">
                    
                    {/* Header */}
                    <header className="component-card header-card">
                        {auth && <AuthControl />}
                        <Cpu className="header-icon" />
                        <h1>Smart Authenticity Ecosystem</h1>
                        <p>Unified Detection for Text, Image, Video, and Audio Deepfakes (Simulated Multilingual Support).</p>
                    </header>

                    {/* Unified Dashboard */}
                    <Dashboard />

                    {/* Input & Analysis Section */}
                    <div className="component-card input-section">
                        <h2>Content Submission</h2>
                        <div className="input-group">
                            <textarea
                                className="input-field"
                                rows="4"
                                placeholder="Paste fake news, a link, or content in Hindi, Tamil, etc., for NLP check..."
                                value={input}
                                onChange={(e) => setInput(e.target.value)}
                                disabled={loading}
                            ></textarea>

                            <div className="flex-row-controls">
                                <label className={`upload-label ${loading ? 'disabled' : 'active'}`}>
                                    <Upload className="upload-icon" />
                                    {file ? 
                                        (file.type.startsWith('audio/') ? <Volume2 className="upload-icon-media" /> : <Zap className="upload-icon-media" />)
                                        : ''}
                                    {file ? `File Selected: ${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB)` : 'Upload Media (Image/Video/Audio, Max 5 MB)'}
                                    <input 
                                        type="file" 
                                        className="hidden-input" 
                                        accept="image/*,video/*,audio/*" 
                                        onChange={(e) => { setFile(e.target.files[0]); setError(null); }} 
                                        disabled={loading}
                                    />
                                </label>

                                <button
                                    onClick={() => setFile(null)}
                                    className="clear-file-btn"
                                    disabled={loading || !file}
                                >
                                    Clear File
                                </button>
                            </div>

                            <button
                                onClick={handleSubmit}
                                className={`submit-button ${
                                    loading || (!input.trim() && !file) ? 'disabled' : 'active'
                                }`}
                                disabled={loading || (!input.trim() && !file)}
                            >
                                {loading && <Loader2 className="submit-spinner" />}
                                {loading ? 'Performing Multimodal Analysis...' : 'Verify Content & Contribute'}
                            </button>
                        </div>
                    </div>

                    {/* Error Display */}
                    {error && (
                        <div className="error-message">
                            {error}
                        </div>
                    )}

                {/* 🔮 Final Result Section — Enhanced Report */}
                {result && (
                    <div className="result-report">
                        
                        {/* Header */}
                        <h2 className="report-header">
                            <resultMeta.icon className={`report-icon`} style={{ color: resultMeta.iconColor }} />
                            <span className="report-title-text">
                                Final Authenticity Report
                            </span>
                        </h2>

                        {/* Verdict */}
                        <div className={`verdict-box ${resultMeta.bgColorClass}`}>
                            <span className="verdict-label">Overall Verdict:</span>
                            <span className={`verdict-text ${resultMeta.color}`}>
                                {resultMeta.text}
                            </span>
                        </div>
                        
                        {/* Real News Counter-Narrative (NEW FEATURE) */}
                        {isHighlyFake && result.realNews && (
                            <div className="real-news-box">
                                <h3 className="real-news-header">
                                    <TrendingUp className="w-5 h-5 mr-2" /> 
                                    Verified Information & Real News Counter-Narrative
                                </h3>
                                <p className="real-news-text">
                                    {result.realNews}
                                </p>
                            </div>
                        )}


                        {/* Probability Meter */}
                        <div className="meter-section">
                            <h3>Probability Score</h3>
                            <div className="progress-bar-container">
                                <div
                                className={`progress-bar ${resultMeta.barColorClass}`}
                                style={{ width: `${result.score * 100}%` }}
                                >
                                <div className="progress-bar-pulse"></div>
                                </div>
                            </div>
                            <p className="meter-confidence">
                                {(result.score * 100).toFixed(2)}% Confidence
                            </p>
                        </div>

                        {/* Explainable AI Findings */}
                        <div className="findings-container">
                            <h3 className="findings-header">
                                <svg xmlns="http://www.w3.org/2000/svg" 
                                    className="findings-icon" fill="none" 
                                    viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" 
                                        strokeWidth={2} 
                                        d="M13 16h-1v-4h-1m1-4h.01M12 20h.01M4 4l16 16" />
                                </svg>
                                Explainable AI Findings
                            </h3>

                            <ul className="findings-list">
                                {result.features.map((feature, index) => (
                                <li
                                    key={index}
                                    className="finding-item"
                                >
                                    <CheckCircle className="finding-icon" />
                                    <div>
                                    <p className="finding-text">
                                        {feature}
                                        <span className="finding-subtitle">
                                        {feature.includes("Visual Artifacts") || feature.includes("Heatmap")
                                            ? "(Simulated CV)"
                                            : feature.includes("Voice") || feature.includes("Pitch")
                                            ? "(Simulated Audio Deepfake)"
                                            : "(Simulated NLP)"}
                                        </span>
                                    </p>
                                    </div>
                                </li>
                                ))}
                            </ul>
                        </div>
                    </div>
                )}
                    
                    <footer className="app-footer">
                        <p>Designed for Hackathon Challenge: Combating Misinformation in Regional Contexts.</p>
                        <p>Features include Community Fact-Checking, Gamification, and Simulated XAI.</p>
                    </footer>
                </div>
            </div>
        </>
    );
};

export default App;
