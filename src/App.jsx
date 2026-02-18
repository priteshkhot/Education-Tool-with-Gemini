import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { initializeApp } from 'firebase/app';
import {
    getAuth,
    signInAnonymously,
    signInWithCustomToken,
    onAuthStateChanged
} from 'firebase/auth';
import {
    getFirestore,
    doc,
    setDoc,
    collection,
    query,
    onSnapshot,
    serverTimestamp,
    // Note: getDocs and where are not used in the final implementation but kept for completeness
} from 'firebase/firestore';

// FIREBASE API KEY APIKEY
// --- Global Variables (Canvas/Local Mockup) ---
// Note: When using a real environment, __app_id, __firebase_config, and __initial_auth_token are provided.
const appId = 'local-study-app';
const firebaseConfig = ;
   
const initialAuthToken = null;

// --- API Configuration ---
// !!! IMPORTANT: INSERT YOUR GOOGLE AI API KEY HERE FOR LOCAL EXECUTION !!!
const GEMINI_API_KEY = ;

const API_URL_BASE = ;
const TTS_API_URL_BASE = ;

// --- Type Definitions for Structured Output (Keep the same) ---
const FLASHCARD_SCHEMA = {
  type: "ARRAY",
  description: "A list of flashcards generated from the text.",
  items: {
    type: "OBJECT",
    properties: {
      question: { type: "STRING", description: "The front of the flashcard." },
      answer: { type: "STRING", description: "The back of the flashcard (the key concept)." },
    },
    required: ["question", "answer"],
    propertyOrdering: ["question", "answer"]
  }
};

const TEST_QUESTION_SCHEMA = {
  type: "ARRAY",
  description: "A list of multiple-choice questions about the provided text.",
  items: {
    type: "OBJECT",
    properties: {
      question: { type: "STRING", description: "The test question." },
      options: {
        type: "ARRAY",
        description: "Exactly four multiple-choice options.",
        items: { type: "STRING" }
      },
      correctAnswer: { type: "STRING", description: "The correct option text." },
      explanation: { type: "STRING", description: "A brief explanation of why the answer is correct." },
    },
    required: ["question", "options", "correctAnswer", "explanation"],
    propertyOrdering: ["question", "options", "correctAnswer", "explanation"]
  }
};

// --- Helper Functions (Keep the same) ---

const formatMathForMarkdown = (text) => {
  if (!text) return "";
  // Simple replacement to ensure LaTeX-style math notation
  return text.replace(/\$\$(.*?)\$\$/g, (match, p1) => `$$${p1.trim()}$$`)
             .replace(/\$(.*?)\$/g, (match, p1) => ` $${p1.trim()} `);
};

// --- TTS Audio Helper Functions (Keep the same) ---
const base64ToArrayBuffer = (base64) => {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
};

const writeString = (view, offset, string) => {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
};

const pcmToWav = (pcm16, sampleRate) => {
  const buffer = new ArrayBuffer(44 + pcm16.byteLength);
  const view = new DataView(buffer);

  // RIFF identifier 'RIFF'
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + pcm16.byteLength, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, 'data');
  view.setUint32(40, pcm16.byteLength, true);

  let offset = 44;
  for (let i = 0; i < pcm16.length; i++) {
    view.setInt16(offset, pcm16[i], true);
    offset += 2;
  }

  return new Blob([view], { type: 'audio/wav' });
};

const callApiWithBackoff = async (payload, baseUrl = API_URL_BASE, maxRetries = 5, initialDelay = 1000) => {
  const apiKey = GEMINI_API_KEY;
  const apiUrl = `${baseUrl}?key=${apiKey}`;

  if (!apiKey && baseUrl.startsWith("https://generativelanguage.googleapis.com")) {
      throw new Error("API Key is missing. Please set GEMINI_API_KEY for local execution.");
  }

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (response.status === 429 && attempt < maxRetries - 1) {
        const delay = initialDelay * Math.pow(2, attempt) + Math.random() * 1000;
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }

      if (!response.ok) {
        const errorBody = await response.json();
        throw new Error(`API Error: ${response.status} - ${errorBody.error?.message || 'Unknown Error'}`);
      }

      return await response.json();

    } catch (error) {
      if (attempt === maxRetries - 1) {
        console.error("Gemini API call failed after multiple retries:", error);
        throw error;
      }
      const delay = initialDelay * Math.pow(2, attempt) + Math.random() * 1000;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw new Error("API call failed permanently.");
};


// --- React Component ---

const App = () => {
  // --- Firebase State ---
  const [db, setDb] = useState(null);
  const [auth, setAuth] = useState(null);
  const [userId, setUserId] = useState(null);
  const [isAuthReady, setIsAuthReady] = useState(false);

  // --- App State ---
  const [chapterText, setChapterText] = useState('');
  const [fileError, setFileError] = useState(null); // For file upload errors
  const [sessionId, setSessionId] = useState(null);
  const [sessionData, setSessionData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [activeTab, setActiveTab] = useState('input'); // 'input', 'flashcards', 'elaboration', 'test', 'report'

  // --- Elaboration State ---
  const [elaborationContext, setElaborationContext] = useState(''); // Text highlighted by user
  const [elaborationResult, setElaborationResult] = useState('');

  // --- Test State ---
  const [testAnswers, setTestAnswers] = useState({}); // {qIndex: selectedOptionText}
  const [testScore, setTestScore] = useState(null); // The final score
  const [report, setReport] = useState(null); // AI-generated report text

  const SESSION_COLLECTION_PATH = `/artifacts/${appId}/users/${userId}/study_sessions`;

  // --- Firebase Initialization and Authentication ---
  useEffect(() => {
    try {
      const firebaseApp = initializeApp(firebaseConfig);
      const firestoreDb = getFirestore(firebaseApp);
      const firebaseAuth = getAuth(firebaseApp);

      setDb(firestoreDb);
      setAuth(firebaseAuth);

      const unsubscribe = onAuthStateChanged(firebaseAuth, async (user) => {
        if (!user) {
          try {
            if (initialAuthToken) {
              await signInWithCustomToken(firebaseAuth, initialAuthToken);
            } else {
              await signInAnonymously(firebaseAuth);
            }
          } catch (e) {
            console.error("Firebase Auth Error:", e);
            setError("Authentication failed. Please check console for details.");
          }
        }
        setUserId(firebaseAuth.currentUser?.uid || 'anonymous-local-' + Math.random().toString(36).substring(2, 9)); // Random ID for local
        setIsAuthReady(true);
      });

      return () => unsubscribe();
    } catch (e) {
      console.error("Firebase setup failed:", e);
      setError("Failed to initialize Firebase.");
    }
  }, []);

  // --- Firestore Data Listener ---
  useEffect(() => {
    if (!isAuthReady || !db || !userId) return;

    if (sessionId) {
      const docRef = doc(db, SESSION_COLLECTION_PATH, sessionId);
      const unsubscribe = onSnapshot(docRef, (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          setChapterText(data.originalText || '');
          setSessionData(data.content || null);
          setReport(data.report || null);
          setTestAnswers(data.answers || {});
          setTestScore(data.score !== undefined ? data.score : null);

          if (data.content && activeTab === 'input') {
            setActiveTab('flashcards');
          }
        }
      }, (e) => {
        console.error("Error listening to session data:", e);
      });
      return () => unsubscribe();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthReady, db, userId, sessionId]);

  // --- File Handling ---

  const handleFileChange = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    // Reset text area and error on new file selection
    setChapterText('');
    setFileError(null);

    // Only reliably process plain text files in this environment
    if (file.type === 'text/plain' || file.name.endsWith('.txt')) {
      const reader = new FileReader();
      reader.onload = (event) => {
        setChapterText(event.target.result);
      };
      reader.onerror = () => {
        setFileError("Error reading file.");
      };
      reader.readAsText(file);
    } else {
      setFileError(`File type .${file.name.split('.').pop()} selected. Only plain text (.txt) file content can be reliably extracted. Please copy and paste the text for other formats.`);
    }
  };

  // --- TTS API Helper ---

  const generateTtsAndGetBase64 = useCallback(async (text, voice = "Kore") => {
    const payload = {
        contents: [{ parts: [{ text: text }] }],
        generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }
            }
        },
        model: "gemini-2.5-flash-preview-tts"
    };

    const result = await callApiWithBackoff(payload, TTS_API_URL_BASE);
    const part = result?.candidates?.[0]?.content?.parts?.[0];
    const audioData = part?.inlineData?.data; // Base64 string
    const mimeType = part?.inlineData?.mimeType;

    if (audioData && mimeType && mimeType.startsWith("audio/L16")) {
        // Return the Base64 audio string and the mimeType for later conversion to WAV
        const rateMatch = mimeType.match(/rate=(\d+)/);
        const sampleRate = rateMatch ? parseInt(rateMatch[1], 10) : 24000;
        return { base64: audioData, sampleRate: sampleRate };
    } else {
        throw new Error("TTS API did not return valid audio data.");
    }
  }, []);

  // const preloadTtsForFlashcards = useCallback(async (flashcards) => {
  //   const newFlashcards = JSON.parse(JSON.stringify(flashcards));
  //   const ttsPromises = [];

  //   newFlashcards.forEach((card, index) => {
  //       // Question TTS
  //       ttsPromises.push(
  //           generateTtsAndGetBase64(card.question)
  //           .then(audio => { card.questionTtsBase64 = audio.base64; card.questionTtsSampleRate = audio.sampleRate; })
  //           .catch(e => console.warn(`TTS failed for Q${index}.`, e))
  //       );
  //       // Answer TTS
  //       ttsPromises.push(
  //           generateTtsAndGetBase64(card.answer)
  //           .then(audio => { card.answerTtsBase64 = audio.base64; card.answerTtsSampleRate = audio.sampleRate; })
  //           .catch(e => console.warn(`TTS failed for A${index}.`, e))
  //       );
  //   });

  //   await Promise.all(ttsPromises);
  //   return newFlashcards;
  // }, [generateTtsAndGetBase64]);


  // --- Core Gemini API Functions (unchanged logic) ---

  const generateStructuredContent = useCallback(async (text, prompt, systemInstruction, schema) => {
    const payload = {
      contents: [{ parts: [{ text: `${prompt}:\n\n---\n\n${text}` }] }],
      systemInstruction: { parts: [{ text: systemInstruction }] },
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: schema
      },
    };

    const result = await callApiWithBackoff(payload);
    const jsonString = result.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!jsonString) {
      throw new Error("API did not return valid JSON content.");
    }
    return JSON.parse(jsonString);
  }, []);

  const generateFlashcardsAndTest = useCallback(async (text) => {
    const baseInstruction = "You are an expert educational AI. Your task is to analyze the following chapter text and generate structured study materials. Do not output anything except the requested JSON.";

    const flashcardPrompt = "Generate 10 key concept flashcards (question and answer pairs) from the text, focusing on definitions, processes, and core facts. Ensure all questions and answers are clear and concise. Use LaTeX formatting for any math or science notation.";
    const testPrompt = "Generate 5 multiple-choice questions from the text. Each question must have exactly 4 options. Include the correct answer text and a short explanation for the correct choice. Use LaTeX formatting for any math or science notation.";

    const [flashcards, questions] = await Promise.all([
      generateStructuredContent(text, flashcardPrompt, baseInstruction, FLASHCARD_SCHEMA),
      generateStructuredContent(text, testPrompt, baseInstruction, TEST_QUESTION_SCHEMA)
    ]);

    return { flashcards, questions };
  }, [generateStructuredContent]);


  const elaborateTopic = useCallback(async (topic, contextText) => {
    const systemPrompt = `You are a friendly, knowledgeable, and patient tutor. Your goal is to provide a clear, in-depth, and elaborative explanation for the requested topic. Use simple analogies and examples when appropriate, and ensure all mathematical or scientific notation is formatted using LaTeX syntax (e.g., inline: $E=mc^2$; display: $$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$). Do not use bullet points or markdown headings.`;
    const userQuery = `Provide an elaborative explanation for the following topic/text snippet: "${topic}". Use the following chapter content as context for your explanation:\n\n---\n\n${contextText}`;

    const payload = {
      contents: [{ parts: [{ text: userQuery }] }],
      systemInstruction: { parts: [{ text: systemPrompt }] },
    };

    const result = await callApiWithBackoff(payload);
    return result.candidates?.[0]?.content?.parts?.[0]?.text || "Could not generate an elaboration. Please try again.";
  }, []);

  const generateTestReport = useCallback(async (questions, answers, score) => {
    const questionDetails = questions.map((q, index) => {
      const userAnswer = answers[index] || 'N/A';
      const isCorrect = userAnswer === q.correctAnswer;
      return {
        question: q.question,
        userAnswer: userAnswer,
        correctAnswer: q.correctAnswer,
        isCorrect: isCorrect,
        explanation: q.explanation
      };
    });

    const reportPrompt = `The student scored ${score}/${questions.length} on the recent test. Here are the question details:\n\n${JSON.stringify(questionDetails, null, 2)}\n\nGenerate a constructive, encouraging, and detailed study report. The report must provide: 1. A summary of overall performance. 2. Specific feedback on topics missed (if any) and why the correct answer was right, using the provided explanation. 3. Actionable study recommendations based on the performance.`;

    const systemPrompt = "You are an academic coach. Generate a detailed, single-paragraph report based on the provided test data and score. Use Google Search grounding to make the recommendations and explanations richer and more current.";

    const payload = {
      contents: [{ parts: [{ text: reportPrompt }] }],
      systemInstruction: { parts: [{ text: systemPrompt }] },
      tools: [{ "google_search": {} }],
    };

    const result = await callApiWithBackoff(payload);
    const text = result.candidates?.[0]?.content?.parts?.[0]?.text;
    const sources = result.candidates?.[0]?.groundingMetadata?.groundingAttributions || [];

    return { text, sources };
  }, []);


  // --- Firestore Data Operations ---

  const saveSessionToFirestore = useCallback(async (id, data, text, answers = {}, score = null, reportData = null) => {
    if (!db || !userId) return;
    try {
      const docRef = doc(db, SESSION_COLLECTION_PATH, id);
      await setDoc(docRef, {
        originalText: text,
        content: data, // Includes flashcards with TTS base64
        userId: userId,
        createdAt: serverTimestamp(),
        lastUpdated: serverTimestamp(),
        answers: answers,
        score: score,
        report: reportData,
      }, { merge: true });
    } catch (e) {
      console.error("Error saving session to Firestore:", e);
      setError("Failed to save session data.");
    }
  }, [db, userId, SESSION_COLLECTION_PATH]);


  // --- Event Handlers (Keep the same) ---

  const handleGenerateSession = async () => {
    if (!chapterText.trim() || !isAuthReady || !db || !userId) {
      setError("Please paste chapter text or upload a file, and ensure all services are initialized.");
      return;
    }
    if (!GEMINI_API_KEY) {
         setError("Cannot proceed. Please insert your Google AI API key into the GEMINI_API_KEY variable in the code.");
         return;
    }
    if (chapterText.trim().length < 50) {
      setError("Please provide at least 50 characters of text to generate a meaningful study session.");
      return;
    }

    setLoading(true);
    setError(null);
    setSessionData(null);
    setReport(null);
    setTestAnswers({});
    setTestScore(null);
    setElaborationResult('');
    setElaborationContext('');

    try {
      const newSessionId = doc(collection(db, SESSION_COLLECTION_PATH)).id;
      setSessionId(newSessionId);

      // 1. Generate base content (flashcards and test questions)
      const { flashcards, questions } = await generateFlashcardsAndTest(chapterText);

      // 2. Preload TTS for flashcards
      // const flashcardsWithTts = await preloadTtsForFlashcards(flashcards);
      const data = { flashcards: flashcards, questions };

      // 3. Save everything to Firestore
      await saveSessionToFirestore(newSessionId, data, chapterText);

      setSessionData(data);
      setActiveTab('flashcards');

    } catch (e) {
      console.error("Session generation failed:", e);
      setError(`Failed to generate study session: ${e.message}`);
    } finally {
      setLoading(false);
    }
  };

  const handleReset = () => {
    setChapterText('');
    setFileError(null);
    setSessionData(null);
    setSessionId(null);
    setLoading(false);
    setError(null);
    setActiveTab('input');
    setElaborationContext('');
    setElaborationResult('');
    setTestAnswers({});
    setTestScore(null);
    setReport(null);
  };

  const handleTestAnswerChange = (qIndex, optionText) => {
    setTestAnswers(prev => ({ ...prev, [qIndex]: optionText }));
  };

  const handleSubmitTest = async () => {
    if (!sessionData?.questions) return;
    if (!GEMINI_API_KEY) {
         setError("Cannot proceed. Please insert your Google AI API key into the GEMINI_API_KEY variable in the code.");
         return;
    }

    let score = 0;
    sessionData.questions.forEach((q, index) => {
      if (testAnswers[index] === q.correctAnswer) {
        score += 1;
      }
    });

    setTestScore(score);
    await saveSessionToFirestore(sessionId, sessionData, chapterText, testAnswers, score);

    // Generate Report
    setLoading(true);
    try {
      const reportData = await generateTestReport(sessionData.questions, testAnswers, score);
      setReport(reportData);
      await saveSessionToFirestore(sessionId, sessionData, chapterText, testAnswers, score, reportData);
      setActiveTab('report');
    } catch (e) {
      console.error("Report generation failed:", e);
      setError(`Failed to generate test report: ${e.message}`);
      setActiveTab('report');
    } finally {
      setLoading(false);
    }
  };

  const handleTextSelect = async (e) => {
    const selectedText = window.getSelection().toString().trim();
    if (selectedText.length > 5 && activeTab === 'elaboration') {
      if (!GEMINI_API_KEY) {
         setError("Cannot proceed. Please insert your Google AI API key into the GEMINI_API_KEY variable in the code.");
         return;
      }
      setElaborationContext(selectedText);
      setElaborationResult("Generating elaboration...");
      setLoading(true);
      try {
        const result = await elaborateTopic(selectedText, chapterText);
        setElaborationResult(result);
      } catch (e) {
        console.error("Elaboration error:", e);
        setElaborationResult("Error generating elaboration. Please try a shorter selection.");
      } finally {
        setLoading(false);
      }
    }
  };


  // --- Helper Components for Tabs (Keep the same) ---

  const FlashcardDisplay = ({ flashcards }) => {
    const [currentIndex, setCurrentIndex] = useState(0);
    const [isFlipped, setIsFlipped] = useState(false);
    const [isSpeaking, setIsSpeaking] = useState(false);
    const [currentAudioType, setCurrentAudioType] = useState(null); // 'question' or 'answer'

    useEffect(() => {
      // Reset state when flashcards change
      setCurrentIndex(0);
      setIsFlipped(false);
      setIsSpeaking(false);
      setCurrentAudioType(null);
    }, [flashcards]);

    const playPreloadedAudio = (card, type) => {
      if (isSpeaking) return;

      const base64Key = type === 'question' ? 'questionTtsBase64' : 'answerTtsBase64';
      const sampleRateKey = type === 'question' ? 'questionTtsSampleRate' : 'answerTtsSampleRate';

      const audioBase64 = card[base64Key];
      const sampleRate = card[sampleRateKey];

      if (!audioBase64 || !sampleRate) {
          setError(`No preloaded audio available for the ${type}.`);
          return;
      }

      setIsSpeaking(true);
      setCurrentAudioType(type);

      try {
          const pcmData = base64ToArrayBuffer(audioBase64);
          const pcm16 = new Int16Array(pcmData);
          const wavBlob = pcmToWav(pcm16, sampleRate);
          const audioUrl = URL.createObjectURL(wavBlob);

          const audio = new Audio(audioUrl);
          audio.onended = () => {
              setIsSpeaking(false);
              URL.revokeObjectURL(audioUrl);
          };
          audio.onerror = (e) => {
              console.error("Audio playback error:", e);
              setError("Error playing audio. See console for details.");
              setIsSpeaking(false);
              URL.revokeObjectURL(audioUrl);
          };
          audio.play();

      } catch (e) {
          console.error("Audio conversion/playback error:", e);
          setError("Audio playback error: Data corruption.");
          setIsSpeaking(false);
      }
    };


    if (!flashcards || flashcards.length === 0) return <p className="text-center p-4 text-gray-500">No flashcards generated.</p>;

    const card = flashcards[currentIndex];
    const total = flashcards.length;

    const handleNext = () => {
      setIsFlipped(false);
      setIsSpeaking(false);
      setCurrentIndex((currentIndex + 1) % total);
    };

    const handlePrev = () => {
      setIsFlipped(false);
      setIsSpeaking(false);
      setCurrentIndex((currentIndex - 1 + total) % total);
    };

    return (
      <div className="flex flex-col items-center p-4 h-full">
        <h3 className="text-xl font-semibold mb-4 text-indigo-600">Flashcards ({currentIndex + 1}/{total})</h3>

        <div
          className={`w-full max-w-lg h-64 perspective-1000 cursor-pointer mb-6`}
          onClick={() => {
            setIsFlipped(!isFlipped);
            setIsSpeaking(false);
          }}
        >
          <div className={`relative w-full h-full transition-transform duration-700 rounded-xl shadow-2xl ${isFlipped ? 'rotate-y-180' : ''}`} style={{ transformStyle: 'preserve-3d' }}>
            {/* Front of Card (Question) */}
            <div className="absolute w-full h-full backface-hidden bg-white border border-indigo-200 rounded-xl flex items-center justify-center p-6 transition-all">
              <p className="text-2xl font-bold text-gray-800 text-center select-none">
                {formatMathForMarkdown(card.question)}
              </p>
              {/* TTS Button for Question */}
              <div className="absolute top-3 left-3">
                <button
                    onClick={(e) => {
                        e.stopPropagation(); // Prevent card flip
                        playPreloadedAudio(card, 'question');
                    }}
                    disabled={isSpeaking && currentAudioType === 'answer'}
                    className="text-indigo-600 hover:text-indigo-800 transition disabled:opacity-50 flex items-center p-1 rounded-full bg-indigo-100 shadow"
                    title="Listen to Question (Preloaded)"
                >
                    {isSpeaking && currentAudioType === 'question' ? (
                        <div className="animate-pulse w-5 h-5 flex items-center justify-center">...</div>
                    ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M4 20h-2v-16h2v16zm3 0v-16l13 8-13 8z"/></svg>
                    )}
                    <span className="ml-1 text-xs">⚡ Speak</span>
                </button>
              </div>
              <div className="absolute bottom-3 right-3 text-xs text-gray-400">Click to Reveal</div>
            </div>

            {/* Back of Card (Answer) */}
            <div className="absolute w-full h-full backface-hidden bg-indigo-50 border border-indigo-400 rounded-xl flex items-center justify-center p-6 transition-all transform rotate-y-180">
              <p className="text-xl text-indigo-800 font-medium text-center select-none">
                {formatMathForMarkdown(card.answer)}
              </p>
              {/* TTS Button for Answer */}
              <div className="absolute top-3 left-3">
                <button
                    onClick={(e) => {
                        e.stopPropagation(); // Prevent card flip
                        playPreloadedAudio(card, 'answer');
                    }}
                    disabled={isSpeaking && currentAudioType === 'question'}
                    className="text-indigo-900 hover:text-indigo-700 transition disabled:opacity-50 flex items-center p-1 rounded-full bg-white shadow"
                    title="Listen to Answer (Preloaded)"
                >
                    {isSpeaking && currentAudioType === 'answer' ? (
                        <div className="animate-pulse w-5 h-5 flex items-center justify-center">...</div>
                    ) : (
                        <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor"><path d="M4 20h-2v-16h2v16zm3 0v-16l13 8-13 8z"/></svg>
                    )}
                    <span className="ml-1 text-xs">⚡ Speak</span>
                </button>
              </div>
              <div className="absolute bottom-3 right-3 text-xs text-indigo-400">Click to Hide</div>
            </div>
          </div>
        </div>

        <div className="flex space-x-4">
          <button onClick={handlePrev} className="px-6 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition shadow">
            &larr; Previous
          </button>
          <button onClick={handleNext} className="px-6 py-2 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600 transition shadow-md">
            Next &rarr;
          </button>
        </div>
      </div>
    );
  };

  const ElaborationTool = ({ text }) => (
    <div className="flex flex-col h-full">
      <h3 className="text-xl font-semibold mb-4 text-indigo-600">Elaboration Tool: Highlight for Explanation</h3>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 flex-grow overflow-auto">
        {/* Original Text Area */}
        <div className="bg-white p-4 border border-indigo-200 rounded-xl shadow-inner overflow-y-auto">
          <p className="font-bold text-gray-700 mb-2">Original Chapter Text:</p>
          <div
            className="text-gray-800 whitespace-pre-wrap cursor-pointer leading-relaxed select-text"
            onMouseUp={handleTextSelect}
            dangerouslySetInnerHTML={{ __html: text.replace(/(\n)/g, '<br/>') }}
          />
        </div>

        {/* Elaboration Result Area */}
        <div className="bg-indigo-50 p-4 border border-indigo-400 rounded-xl shadow overflow-y-auto">
          <p className="font-bold text-indigo-700 mb-2">Elaboration for: <span className="italic">{elaborationContext || '...'}</span></p>
          <div className="text-gray-800 whitespace-pre-wrap leading-relaxed">
            {loading && elaborationContext && elaborationResult === "Generating elaboration..." ? (
              <div className="text-center p-8">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600 mx-auto"></div>
                <p className="mt-2 text-indigo-600">Generating expert explanation...</p>
              </div>
            ) : elaborationResult ? (
              <p>{formatMathForMarkdown(elaborationResult)}</p>
            ) : (
              <p className="text-gray-500">Highlight a topic or phrase in the text on the left to get a detailed explanation from your AI tutor.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  const TestDisplay = useMemo(() => {
    const questions = sessionData?.questions || [];

    if (questions.length === 0) return (
      <p className="text-center p-4 text-gray-500">No test questions available.</p>
    );

    if (testScore !== null) {
      return (
        <div className="text-center p-12 bg-green-50 rounded-xl border border-green-300 shadow-lg">
          <h3 className="text-3xl font-bold text-green-600 mb-4">Test Complete!</h3>
          <p className="text-xl text-gray-700 mb-6">Your score: <span className="font-extrabold text-green-700">{testScore} out of {questions.length}</span></p>
          <p className="text-lg text-gray-600">Head over to the **Report** tab for detailed analysis and study recommendations.</p>
          <button
            onClick={() => setActiveTab('report')}
            className="mt-6 px-8 py-3 bg-indigo-600 text-white font-semibold rounded-lg shadow-md hover:bg-indigo-700 transition"
          >
            Go to Report
          </button>
        </div>
      );
    }

    const isTestComplete = questions.every((_, index) => testAnswers.hasOwnProperty(index));

    return (
      <div className="p-4 overflow-y-auto h-full">
        <h3 className="text-2xl font-semibold mb-6 text-indigo-600">Assessment Test ({questions.length} Questions)</h3>
        <p className="text-sm text-gray-500 mb-4">Select one option for each question.</p>

        <div className="space-y-8">
          {questions.map((q, qIndex) => (
            <div key={qIndex} className="bg-white p-5 rounded-xl shadow-md border border-gray-100">
              <p className="text-lg font-medium text-gray-800 mb-3">
                {qIndex + 1}. {formatMathForMarkdown(q.question)}
              </p>
              <div className="space-y-2">
                {q.options.map((option, oIndex) => (
                  <label
                    key={oIndex}
                    className={`flex items-center p-3 rounded-lg cursor-pointer transition ${testAnswers[qIndex] === option ? 'bg-indigo-100 border-indigo-400' : 'bg-gray-50 hover:bg-gray-100'}`}
                  >
                    <input
                      type="radio"
                      name={`q-${qIndex}`}
                      value={option}
                      checked={testAnswers[qIndex] === option}
                      onChange={() => handleTestAnswerChange(qIndex, option)}
                      className="form-radio h-4 w-4 text-indigo-600 border-gray-300 focus:ring-indigo-500"
                    />
                    <span className="ml-3 text-gray-700">{formatMathForMarkdown(option)}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-8 text-center">
          <button
            onClick={handleSubmitTest}
            disabled={!isTestComplete
              // page remains on submitting
              //  || loading 
              }
            className={`px-10 py-3 font-semibold rounded-lg shadow-lg transition ${
              isTestComplete && !loading
                ? 'bg-green-600 text-white hover:bg-green-700'
                : 'bg-gray-300 text-gray-500 cursor-not-allowed'
            }`}
          >
            {loading ? 'Submitting...' : `Submit Test (${Object.keys(testAnswers).length}/${questions.length} answered)`}
          </button>
        </div>
      </div>
    );
  }, [sessionData, testAnswers, testScore, loading]);

  const ReportDisplay = () => {
    const questions = sessionData?.questions || [];

    if (testScore === null || questions.length === 0) {
      return (
        <div className="text-center p-8">
          <p className="text-xl text-gray-500">Please complete the Test first to generate your personalized report.</p>
        </div>
      );
    }

    const { text, sources } = report || {};

    return (
      <div className="p-4 overflow-y-auto h-full">
        <h3 className="text-2xl font-bold text-indigo-600 mb-4">Study Session Report</h3>
        <div className="p-6 bg-white border border-indigo-200 rounded-xl shadow-lg mb-6">
          <p className="text-xl font-semibold text-gray-800 mb-2">Overall Score:</p>
          <p className="text-4xl font-extrabold text-green-600">{testScore} / {questions.length}</p>
        </div>

        <div className="p-6 bg-indigo-50 border border-indigo-400 rounded-xl shadow mb-6">
          <p className="text-xl font-semibold text-indigo-700 mb-3">AI Coach Analysis</p>
          {loading ? (
            <div className="text-center p-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600 mx-auto"></div>
              <p className="mt-2 text-indigo-600">Generating detailed report...</p>
            </div>
          ) : text ? (
            <p className="whitespace-pre-wrap text-gray-800">{formatMathForMarkdown(text)}</p>
          ) : (
            <p className="text-gray-500">Report generation failed or is currently unavailable.</p>
          )}

          {sources && sources.length > 0 && (
            <div className="mt-4 pt-4 border-t border-indigo-200">
              <p className="font-medium text-sm text-indigo-700 mb-2">Sources for Grounding:</p>
              <ul className="list-disc list-inside space-y-1 text-xs text-gray-600">
                {sources.map((src, index) => src.uri && (
                  <li key={index}>
                    <a href={src.uri} target="_blank" rel="noopener noreferrer" className="hover:underline text-indigo-500">
                      {src.title || src.uri}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <h4 className="text-xl font-semibold text-gray-700 mb-4">Test Review</h4>
        <div className="space-y-4">
          {questions.map((q, qIndex) => {
            const userAnswer = testAnswers[qIndex];
            const isCorrect = userAnswer === q.correctAnswer;
            return (
              <div
                key={qIndex}
                className={`p-4 rounded-lg shadow-sm border ${isCorrect ? 'bg-green-50 border-green-300' : 'bg-red-50 border-red-300'}`}
              >
                <p className="font-bold text-gray-800 mb-1">Q{qIndex + 1}: {formatMathForMarkdown(q.question)}</p>
                <p className="text-sm">
                  Your Answer: <span className={`font-medium ${isCorrect ? 'text-green-600' : 'text-red-600'}`}>
                    {formatMathForMarkdown(userAnswer || 'No Answer')}
                  </span>
                </p>
                <p className="text-sm">
                  Correct Answer: <span className="font-medium text-green-600">{formatMathForMarkdown(q.correctAnswer)}</span>
                </p>
                <p className="text-xs italic mt-2 text-gray-600">
                  Explanation: {formatMathForMarkdown(q.explanation)}
                </p>
              </div>
            );
          })}
        </div>
      </div>
    );
  };


  // --- Main Render Function (Keep the same) ---

  const renderContent = () => {
    if (!isAuthReady) {
      return (
        <div className="text-center p-12">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-indigo-500 mx-auto"></div>
          <p className="mt-4 text-indigo-600">Authenticating and connecting to database...</p>
        </div>
      );
    }

    if (activeTab === 'input' || !sessionData) {
      return (
        <div className="p-8 bg-white rounded-xl shadow-lg max-w-3xl w-full mx-auto my-8">
          <h2 className="text-3xl font-bold text-indigo-700 mb-6">Create a New Study Session</h2>
          <p className="text-gray-600 mb-4">Input your chapter text below or upload a plain text file.</p>

          <div className="mb-6">
            <label htmlFor="file-upload" className="block text-sm font-medium text-gray-700 mb-2">
              Upload Document (.txt recommended)
            </label>
            <input
              id="file-upload"
              type="file"
              accept=".txt"
              onChange={handleFileChange}
              disabled={loading}
              className="block w-full text-sm text-gray-500 file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-indigo-50 file:text-indigo-700 hover:file:bg-indigo-100"
            />
            {fileError && <p className="mt-2 text-sm text-yellow-600 bg-yellow-50 p-2 rounded-lg">{fileError}</p>}
          </div>


          <textarea
            className="w-full p-4 border-2 border-indigo-300 rounded-xl focus:ring-indigo-500 focus:border-indigo-500 text-gray-800 h-64 shadow-inner resize-none"
            placeholder="...or paste your chapter text here (minimum 50 characters)..."
            value={chapterText}
            onChange={(e) => setChapterText(e.target.value)}
            disabled={loading}
          />

          {error && <div className="p-3 bg-red-100 border border-red-400 text-red-700 rounded-lg mt-4">{error}</div>}

          <div className="flex justify-end space-x-4 mt-6">
            <button
              onClick={handleReset}
              disabled={loading}
              className="px-6 py-3 bg-gray-200 text-gray-700 rounded-lg shadow hover:bg-gray-300 transition disabled:opacity-50"
            >
              Reset
            </button>
            <button
              onClick={handleGenerateSession}
              disabled={loading || chapterText.trim().length < 50}
              className="px-6 py-3 bg-indigo-600 text-white font-semibold rounded-lg shadow-md hover:bg-indigo-700 transition disabled:opacity-50"
            >
              {loading ? (
                <span className="flex items-center">
                  <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white mr-3"></div>
                  Generating Session...
                </span>
              ) : 'Generate Session'}
            </button>
          </div>
          <p className="text-xs text-gray-400 mt-4 text-right">User ID: {userId}</p>
        </div>
      );
    }

    // Study Session Content
    return (
      <div className="p-4 flex flex-col h-full">
        <div className="flex border-b border-indigo-200 mb-4 sticky top-0 bg-white z-10 rounded-xl shadow-sm p-2">
          {['flashcards', 'elaboration', 'test', 'report'].map(tab => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={`px-4 py-2 text-sm font-medium rounded-lg transition-all capitalize ${
                activeTab === tab
                  ? 'bg-indigo-600 text-white shadow-md'
                  : 'text-indigo-600 hover:bg-indigo-50'
              }`}
            >
              {tab === 'elaboration' ? 'Elaboration Tool' : tab}
            </button>
          ))}
          <button
            onClick={handleReset}
            className="ml-auto px-4 py-2 text-sm font-medium text-red-500 rounded-lg hover:bg-red-50 transition"
          >
            Start New Session
          </button>
        </div>

        <div className="flex-grow overflow-y-auto">
          {error && <div className="p-3 bg-red-100 border border-red-400 text-red-700 rounded-lg mb-4">{error}</div>}

          {activeTab === 'flashcards' && <FlashcardDisplay flashcards={sessionData.flashcards} />}
          {activeTab === 'elaboration' && <ElaborationTool text={chapterText} />}
          {activeTab === 'test' && TestDisplay}
          {activeTab === 'report' && <ReportDisplay />}
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 p-4 font-sans flex justify-center items-start lg:items-center">
      <div className="w-full max-w-6xl min-h-[80vh] bg-white rounded-xl shadow-2xl">
        {renderContent()}
      </div>
    </div>
  );
};

export default App;