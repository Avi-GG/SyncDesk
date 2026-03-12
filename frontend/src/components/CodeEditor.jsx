import { useEffect, useRef, useState } from "react";
import { Box, Button, HStack, Text } from "@chakra-ui/react";
import { Editor } from "@monaco-editor/react";
import LanguageSelector from "./LanguageSelector";
import Output from "./Output";
import { CODE_SNIPPETS } from "../helpers/constants";
import { useSocket } from "../context/SocketContext";

const COLORS = ["#FF5733", "#33C1FF", "#9B59B6", "#2ECC71", "#F1C40F"];
const getCodeStorageKey = (roomId, language) => `code_${roomId}_${language}`;

const CodeEditor = ({ roomId = "default-room", username }) => {
	const { socket, onlineUsers } = useSocket();
	const editorRef = useRef(null);
	const valueRef = useRef("");
	const languageRef = useRef("");

	const [language, setLanguage] = useState(() => {
		const savedLanguage = sessionStorage.getItem(`language_${roomId}`);
		return savedLanguage || "javascript";
	});
	languageRef.current = language;

	// Initialize state from sessionStorage if available
	const [value, setValue] = useState(() => {
		const savedLanguage = sessionStorage.getItem(`language_${roomId}`) || "javascript";
		const savedCode = sessionStorage.getItem(
			getCodeStorageKey(roomId, savedLanguage)
		);
		return savedCode || CODE_SNIPPETS[savedLanguage] || "";
	});

	const [userCursors, setUserCursors] = useState({});
	const storedUsername = localStorage.getItem("username");
	const [editorUsername, setEditorUsername] = useState(
		username || storedUsername || "User"
	);

	const debounceRef = useRef(null);
	const userColorMap = useRef({});
	const [mode, setMode] = useState("preview");
	const [codeLock, setCodeLock] = useState(null);

	// Save to sessionStorage whenever value or language changes
	useEffect(() => {
		valueRef.current = value || "";
		sessionStorage.setItem(getCodeStorageKey(roomId, language), value || "");
		sessionStorage.setItem(`code_${roomId}`, value || "");
	}, [value, roomId, language]);

	useEffect(() => {
		languageRef.current = language;
		sessionStorage.setItem(`language_${roomId}`, language);
	}, [language, roomId]);

	// Update editorUsername if prop changes
	useEffect(() => {
		if (username) {
			setEditorUsername(username);
		} else {
			const stored = localStorage.getItem("username");
			if (stored) setEditorUsername(stored);
		}
	}, [username]);

	const assignColor = (id) => {
		if (!id) return COLORS[0];
		if (!userColorMap.current[id]) {
			const used = new Set(Object.values(userColorMap.current));
			const firstFree = COLORS.find((c) => !used.has(c));
			userColorMap.current[id] =
				firstFree ??
				COLORS[Object.keys(userColorMap.current).length % COLORS.length];
		}
		return userColorMap.current[id];
	};

	const applyEditorValue = (nextValue, preservePosition = true) => {
		if (!editorRef.current || editorRef.current.getValue() === nextValue) return;
		const position = preservePosition ? editorRef.current.getPosition() : null;
		editorRef.current.setValue(nextValue);
		if (position) editorRef.current.setPosition(position);
	};

	const isEditing = codeLock?.userId === socket?.id;
	const isReadOnly = mode !== "edit" || !isEditing;
	const editorStatusText = codeLock
		? `${codeLock.username} is editing right now`
		: "No one is editing right now";

	// Socket listeners
	useEffect(() => {
		if (!socket || !editorUsername) return;

		socket.emit("join_room", { roomId, username: editorUsername });
		socket.emit("get-editor-lock-state", { roomId, editorType: "code" });

		const onCodeChanged = (newCode) => {
			if (typeof newCode !== "string" || valueRef.current === newCode) return;
			valueRef.current = newCode;
			setValue(newCode);
			sessionStorage.setItem(
				getCodeStorageKey(roomId, languageRef.current),
				newCode
			);
			applyEditorValue(newCode);
		};

		const onLanguageChanged = ({ language: nextLanguage, code }) => {
			if (!nextLanguage || typeof code !== "string") return;
			languageRef.current = nextLanguage;
			setLanguage(nextLanguage);
			valueRef.current = code;
			setValue(code);
			sessionStorage.setItem(`language_${roomId}`, nextLanguage);
			sessionStorage.setItem(getCodeStorageKey(roomId, nextLanguage), code);
			sessionStorage.setItem(`code_${roomId}`, code);
			applyEditorValue(code, false);
		};

		const onCursorPosition = ({
			userId,
			username: remoteUsername,
			position,
			selection,
		}) => {
			if (!position || !position.lineNumber || !position.column) return;
			setUserCursors((prev) => ({
				...prev,
				[userId]: {
					position,
					selection,
					username: remoteUsername,
					color: assignColor(userId),
				},
			}));
		};

		const onEditorLockState = ({ editorType, lock }) => {
			if (editorType !== "code") return;
			setCodeLock(lock);
			if (!lock) {
				setMode((current) => (current === "edit" ? "preview" : current));
				return;
			}
			setMode(lock.userId === socket.id ? "edit" : "preview");
		};

		const onEditorLockDenied = ({ editorType, lock }) => {
			if (editorType !== "code") return;
			setCodeLock(lock || null);
			setMode("preview");
		};

		const onUserLeft = (leftId) => {
			setUserCursors((prev) => {
				const updated = { ...prev };
				delete updated[leftId];
				return updated;
			});
			const styleElement = document.querySelector(
				`style[data-user="remote-cursor-${String(leftId).replace(
					/[^a-zA-Z0-9]/g,
					"_"
				)}"]`
			);
			if (styleElement) styleElement.remove();
			delete userColorMap.current[leftId];
		};

		socket.off("code-changed", onCodeChanged);
		socket.off("language-changed", onLanguageChanged);
		socket.off("cursor-position", onCursorPosition);
		socket.off("editor-lock-state", onEditorLockState);
		socket.off("editor-lock-denied", onEditorLockDenied);
		socket.off("user-left", onUserLeft);

		socket.on("code-changed", onCodeChanged);
		socket.on("language-changed", onLanguageChanged);
		socket.on("cursor-position", onCursorPosition);
		socket.on("editor-lock-state", onEditorLockState);
		socket.on("editor-lock-denied", onEditorLockDenied);
		socket.on("user-left", onUserLeft);

		return () => {
			socket.emit("leave_room", { roomId, username: editorUsername });
			socket.off("code-changed", onCodeChanged);
			socket.off("language-changed", onLanguageChanged);
			socket.off("cursor-position", onCursorPosition);
			socket.off("editor-lock-state", onEditorLockState);
			socket.off("editor-lock-denied", onEditorLockDenied);
			socket.off("user-left", onUserLeft);
		};
	}, [socket, roomId, editorUsername]);

	useEffect(() => {
		if (!editorRef.current) return;
		editorRef.current.updateOptions({ readOnly: isReadOnly });
	}, [isReadOnly]);

	const injectCSSClass = (cursorClassName, selectionClassName, color, label, position) => {
		const existingStyle = document.querySelector(
			`style[data-user="${cursorClassName}"]`
		);
		if (existingStyle) existingStyle.remove();

		const isNearTop = position && position.lineNumber <= 3;
		const topOffset = isNearTop ? "20px" : "-25px";
		const isAtStart = position && position.column <= 5;
		const leftOffset = isAtStart ? "0" : "-50%";
		const leftPosition = isAtStart ? "10px" : "0";

		const style = document.createElement("style");
		style.setAttribute("data-user", cursorClassName);
		style.innerHTML = `
      .${cursorClassName}::after {
        content: "${label}";
        position: absolute;
        background: ${color};
        color: white;
        padding: 3px 8px;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 500;
        top: ${topOffset};
        left: ${leftPosition};
        transform: translateX(${leftOffset});
        white-space: nowrap;
        z-index: 9999;
        pointer-events: none;
        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
        border: 1px solid rgba(255,255,255,0.2);
        max-width: 160px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .${cursorClassName} {
        border-left: 2px solid ${color};
        margin-left: -1px;
        box-sizing: border-box;
        width: 2px !important;
        position: relative;
        overflow: visible;
      }
      .${selectionClassName} {
        background: ${color}33;
      }
    `;
		document.head.appendChild(style);
	};

	const handleEditorMount = (editor) => {
		editorRef.current = editor;
		valueRef.current = editor.getValue();
		editor.focus();

		editor.onDidChangeCursorSelection((e) => {
			const position = e.selection.getPosition();
			if (!socket || !editorUsername) return;
			socket.emit("cursor-position", {
				roomId,
				userId: socket.id,
				username: editorUsername,
				position,
				selection: {
					startLineNumber: e.selection.startLineNumber,
					startColumn: e.selection.startColumn,
					endLineNumber: e.selection.endLineNumber,
					endColumn: e.selection.endColumn,
				},
			});
		});
	};

	// Render remote cursors
	useEffect(() => {
		if (!editorRef.current || !window.monaco) return;
		const editor = editorRef.current;

		const decorations = Object.entries(userCursors)
			.filter(([id]) => id !== (socket?.id || ""))
			.flatMap(
				([userId, { position, selection, color, username: remoteUsername }]) => {
				if (!position || !position.lineNumber || !position.column) return null;

				const safeUserId = String(userId).replace(
					/[^a-zA-Z0-9]/g,
					"_"
				);
				const cursorClassName = `remote-cursor-${safeUserId}`;
				const selectionClassName = `remote-selection-${safeUserId}`;
				injectCSSClass(
					cursorClassName,
					selectionClassName,
					color,
					remoteUsername,
					position
				);

				const userDecorations = [];
				const hasSelection =
					selection &&
					(selection.startLineNumber !== selection.endLineNumber ||
						selection.startColumn !== selection.endColumn);

				if (hasSelection) {
					userDecorations.push({
						range: new window.monaco.Range(
							selection.startLineNumber,
							selection.startColumn,
							selection.endLineNumber,
							selection.endColumn
						),
						options: {
							className: selectionClassName,
							stickiness:
								window.monaco.editor.TrackedRangeStickiness
									.NeverGrowsWhenTypingAtEdges,
						},
					});
				}

				userDecorations.push({
					range: new window.monaco.Range(
						position.lineNumber,
						position.column,
						position.lineNumber,
						position.column
					),
					options: {
						className: cursorClassName,
						afterContentClassName: cursorClassName,
						inlineClassName: cursorClassName,
						stickiness:
							window.monaco.editor.TrackedRangeStickiness
								.NeverGrowsWhenTypingAtEdges,
					},
				});

				return userDecorations;
			})
			.filter(Boolean);

		const ids = editor.deltaDecorations([], decorations);
		return () => {
			try {
				editor.deltaDecorations(ids, []);
			} catch {
				/* editor disposed */
			}
		};
	}, [userCursors, socket?.id]);

	const handleLanguageChange = (lang) => {
		const nextValue =
			sessionStorage.getItem(getCodeStorageKey(roomId, lang)) ||
			CODE_SNIPPETS[lang] ||
			"";

		languageRef.current = lang;
		setLanguage(lang);
		setValue(nextValue);
		valueRef.current = nextValue;
		sessionStorage.setItem(`language_${roomId}`, lang);
		sessionStorage.setItem(getCodeStorageKey(roomId, lang), nextValue);
		sessionStorage.setItem(`code_${roomId}`, nextValue);
		applyEditorValue(nextValue, false);
		clearTimeout(debounceRef.current);
		if (socket) {
			socket.emit("language-changed", { roomId, language: lang, code: nextValue });
			socket.emit("code-changed", { roomId, code: nextValue });
		}
	};

	const handleCodeChange = (newValue) => {
		if (isReadOnly) return;
		const nextValue = newValue || "";
		valueRef.current = nextValue;
		setValue(nextValue);
		clearTimeout(debounceRef.current);
		debounceRef.current = setTimeout(() => {
			if (!socket) return;
			socket.emit("code-changed", { roomId, code: nextValue });
		}, 300);
	};

	const handlePreviewMode = () => {
		setMode("preview");
		if (socket && codeLock?.userId === socket.id) {
			socket.emit("release-editor-lock", { roomId, editorType: "code" });
		}
	};

	const handleEditMode = () => {
		if (!socket) return;
		socket.emit("acquire-editor-lock", {
			roomId,
			editorType: "code",
			username: editorUsername,
		});
	};

	return (
		<div>
			{/* Online Users */}
			<div className="text-white">
				<h4>Online Users:</h4>
				<div className="m-3">
					{onlineUsers?.map((user) => (
						<span
							key={user.id}
							style={{
								backgroundColor: "rgba(255,255,255,0.1)",
								display: "inline-flex",
								alignItems: "center",
								gap: "6px",
								padding: "4px 8px",
								borderRadius: "999px",
							}}
							className="py-1 px-2 mx-1 rounded-[999px]"
							title={user.id}
						>
							<span
								style={{
									width: "10px",
									height: "10px",
									borderRadius: "50%",
									backgroundColor: assignColor(user.id),
								}}
							></span>
							{user.username || "User"}
						</span>
					))}
				</div>
			</div>

			{/* Editor & Output */}
			<Box>
				<HStack spacing={4}>
					<Box w="50%">
						<HStack justify="space-between" align="flex-start" mb={4}>
							<Box>
								<LanguageSelector
									language={language}
									onSelect={handleLanguageChange}
									isDisabled={isReadOnly}
								/>
								<Text mt={2} ml={2} fontSize="sm" color="gray.400">
									{editorStatusText}
								</Text>
							</Box>
							<HStack spacing={2}>
								<Button
									size="sm"
									bg={mode === "preview" ? "whiteAlpha.900" : "whiteAlpha.300"}
									color={mode === "preview" ? "gray.900" : "gray.500"}
									borderWidth="1px"
									borderColor={mode === "preview" ? "whiteAlpha.700" : "whiteAlpha.400"}
									_hover={{
										bg:
											mode === "preview" ? "whiteAlpha.800" : "whiteAlpha.400",
									}}
									onClick={handlePreviewMode}
								>
									Preview
								</Button>
								<Button
									size="sm"
									colorScheme="orange"
									variant={mode === "edit" ? "solid" : "outline"}
									onClick={handleEditMode}
									isDisabled={!!codeLock && codeLock.userId !== socket?.id}
								>
									Edit
								</Button>
							</HStack>
						</HStack>
						<Editor
							height="75vh"
							language={language}
							theme="vs-dark"
							options={{ minimap: { enabled: false }, readOnly: isReadOnly }}
							defaultValue={value || CODE_SNIPPETS[language]}
							onMount={handleEditorMount}
							onChange={handleCodeChange}
						/>
					</Box>
					<Output editorRef={editorRef} language={language} />
				</HStack>
			</Box>
		</div>
	);
};

export default CodeEditor;
