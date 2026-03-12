import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import cors from "cors";
import http from "http";
import { Server } from "socket.io";
import axios from "axios";
import Document from "./models/Document.js";
import User from "./models/User.js";

dotenv.config();
const app = express();
const server = http.createServer(app);

app.use(cors({ origin: "http://localhost:5173", credentials: true }));
app.use(express.json());

// Routes
import authRoutes from "./routes/authRoutes.js";
import ChatMessage from "./models/ChatMessage.js";
import codeEditorRoutes from "./routes/codeEditorRoutes.js";
import { send } from "process";
app.use("/api/auth", authRoutes);
app.use("/", codeEditorRoutes);

// MongoDB Connection
mongoose
	.connect(process.env.MONGO_URI)
	.then(() => console.log("MongoDB Connected"))
	.catch((err) => console.log(err));

// 🔌 Socket.IO Setup
const io = new Server(server, {
	cors: {
		origin: "http://localhost:5173",
		methods: ["GET", "POST"],
	},
});

const typingUsers = new Map(); // roomId -> Map(username -> timeout)
const cursorPositions = new Map(); // roomId -> Map(username -> position)
const onlineUsers = new Map(); // roomId => Set of { id, username }
const roomCodes = new Map(); // roomId -> latest code snapshot
const roomLanguages = new Map(); // roomId -> current code language
const roomCodeByLanguage = new Map(); // roomId -> { [language]: code }
const roomDocuments = new Map(); // roomId -> latest docs snapshot
const roomWhiteboards = new Map(); // roomId -> latest whiteboard image
const editorLocks = new Map(); // `${roomId}:${editorType}` -> { userId, username }

const documents = {}; // In-memory store

const getUserRoleForDoc = (doc, userId) => {
	if (!doc || !doc.collaborators) return null;
	const collab = doc.collaborators.find((c) => c.userId.toString() === userId);
	return collab ? collab.role : null;
};

const getEditorLockKey = (roomId, editorType) => `${roomId}:${editorType}`;

const releaseLocksForSocket = (socket, roomIdOverride) => {
	for (const [key, lock] of editorLocks.entries()) {
		if (lock.userId !== socket.id) continue;
		const [lockRoomId, editorType] = key.split(":");
		const roomId = roomIdOverride || lockRoomId;
		editorLocks.delete(key);
		io.to(roomId).emit("editor-lock-state", {
			roomId,
			editorType,
			lock: null,
		});
	}
};

io.on("connection", (socket) => {
	console.log("User connected:", socket.id);

	socket.on("get-document", async ({ docId, userId }) => {
		try {
			if (!docId) return;
			if (roomDocuments.has(docId)) {
				socket.emit("load-document", roomDocuments.get(docId));
				return;
			}
			const document = await findOrCreateDocument(docId, userId);
			roomDocuments.set(docId, document.data || "");
			socket.emit("load-document", document.data || "");
		} catch (error) {
			console.error("get-document error:", error);
			socket.emit("load-document", "");
		}
	});

	socket.on("join_room", async ({ roomId, username }) => {
		try {
			socket.join(roomId);
			socket.data = { ...(socket.data || {}), roomId, username };
			console.log(`User ${username} (${socket.id}) joined room ${roomId}`);

			console.log(
				`Socket ${socket.id} is now in rooms:`,
				Array.from(socket.rooms),
			);

			if (!onlineUsers.has(roomId)) {
				onlineUsers.set(roomId, new Set());
			}
			const roomSet = onlineUsers.get(roomId);

			for (const userStr of roomSet) {
				const user = JSON.parse(userStr);
				if (user.username === username) {
					roomSet.delete(userStr);
				}
			}

			roomSet.add(JSON.stringify({ id: socket.id, username }));

			const usersArray = Array.from(roomSet).map((u) => JSON.parse(u));
			io.to(roomId).emit("online_users", usersArray);
			console.log(`Emitted online_users to room ${roomId}:`, usersArray);

			if (roomLanguages.has(roomId)) {
				socket.emit("language-changed", {
					language: roomLanguages.get(roomId),
					code: roomCodes.get(roomId) || "",
				});
			}

			if (roomCodes.has(roomId)) {
				socket.emit("code-changed", roomCodes.get(roomId));
			}

			const previousMessages = await ChatMessage.find({ roomId }).sort({
				timestamp: 1,
			});
			socket.emit("previous_messages", previousMessages);
		} catch (error) {
			console.error("join_room error:", error);
		}
	});

	socket.on("leave_room", ({ roomId, username }) => {
		releaseLocksForSocket(socket, roomId);
		socket.leave(roomId);

		if (roomId && onlineUsers.has(roomId)) {
			const roomSet = onlineUsers.get(roomId);
			for (const userStr of roomSet) {
				const user = JSON.parse(userStr);
				if (user.id === socket.id || user.username === username) {
					roomSet.delete(userStr);
				}
			}
			const usersArray = Array.from(roomSet).map((u) => JSON.parse(u));
			io.to(roomId).emit("online_users", usersArray);
		}
	});

	socket.on("draw_line", ({ roomId, x0, y0, x1, y1, color }) => {
		socket.to(roomId).emit("draw_line", { x0, y0, x1, y1, color });
	});

	socket.on("drawing_cursor", ({ roomId, x, y, userId, username }) => {
		if (!roomId || x == null || y == null || !userId || !username) return;
		socket
			.to(roomId)
			.emit("drawing_cursor", { x, y, userId: socket.id, username });
	});

	socket.on("send_message", async ({ roomId, message, sender }) => {
		try {
			const roomTypingUsers = typingUsers.get(roomId);
			if (roomTypingUsers && roomTypingUsers.has(sender)) {
				clearTimeout(roomTypingUsers.get(sender));
				roomTypingUsers.delete(sender);
				socket.to(roomId).emit("user-stopped-typing", sender);
			}
			await ChatMessage.create({ roomId, message, sender });
			io.to(roomId).emit("receive_message", {
				message,
				sender,
				senderId: socket.id,
			});
		} catch (error) {
			console.error("send_message error:", error);
		}
	});

	socket.on("code-changed", ({ roomId, code }) => {
		if (!roomId || typeof code !== "string") return;
		roomCodes.set(roomId, code);
		const currentLanguage = roomLanguages.get(roomId);
		if (currentLanguage) {
			const roomLanguageCodes = roomCodeByLanguage.get(roomId) || {};
			roomLanguageCodes[currentLanguage] = code;
			roomCodeByLanguage.set(roomId, roomLanguageCodes);
		}
		socket.to(roomId).emit("code-changed", code);
	});

	socket.on("language-changed", ({ roomId, language, code }) => {
		if (!roomId || !language || typeof code !== "string") return;
		roomLanguages.set(roomId, language);
		roomCodes.set(roomId, code);
		const roomLanguageCodes = roomCodeByLanguage.get(roomId) || {};
		roomLanguageCodes[language] = code;
		roomCodeByLanguage.set(roomId, roomLanguageCodes);
		socket.to(roomId).emit("language-changed", { language, code });
	});

	socket.on("get-editor-lock-state", ({ roomId, editorType }) => {
		if (!roomId || !editorType) return;
		const key = getEditorLockKey(roomId, editorType);
		socket.emit("editor-lock-state", {
			roomId,
			editorType,
			lock: editorLocks.get(key) || null,
		});
	});

	socket.on("acquire-editor-lock", ({ roomId, editorType, username }) => {
		if (!roomId || !editorType || !username) return;
		const key = getEditorLockKey(roomId, editorType);
		const existingLock = editorLocks.get(key);
		if (existingLock && existingLock.userId !== socket.id) {
			socket.emit("editor-lock-denied", {
				roomId,
				editorType,
				lock: existingLock,
			});
			return;
		}
		const nextLock = { userId: socket.id, username };
		editorLocks.set(key, nextLock);
		io.to(roomId).emit("editor-lock-state", {
			roomId,
			editorType,
			lock: nextLock,
		});
	});

	socket.on("release-editor-lock", ({ roomId, editorType }) => {
		if (!roomId || !editorType) return;
		const key = getEditorLockKey(roomId, editorType);
		const existingLock = editorLocks.get(key);
		if (!existingLock || existingLock.userId !== socket.id) return;
		editorLocks.delete(key);
		io.to(roomId).emit("editor-lock-state", {
			roomId,
			editorType,
			lock: null,
		});
	});

	socket.on("user-typing", ({ roomId, username }) => {
		if (!roomId || !username) return;
		if (!typingUsers.has(roomId)) {
			typingUsers.set(roomId, new Map());
		}
		const roomTypingUsers = typingUsers.get(roomId);
		if (roomTypingUsers.has(username)) {
			clearTimeout(roomTypingUsers.get(username));
		}
		socket.to(roomId).emit("user-typing", username);
		const timeoutId = setTimeout(() => {
			roomTypingUsers.delete(username);
			socket.to(roomId).emit("user-stopped-typing", username);
		}, 2000);
		roomTypingUsers.set(username, timeoutId);
	});

	socket.on("user-stopped-typing", ({ roomId, username }) => {
		if (!roomId || !username) return;
		const roomTypingUsers = typingUsers.get(roomId);
		if (roomTypingUsers && roomTypingUsers.has(username)) {
			clearTimeout(roomTypingUsers.get(username));
			roomTypingUsers.delete(username);
			socket.to(roomId).emit("user-stopped-typing", username);
		}
	});

	socket.on("cursor-position", ({ roomId, userId, username, position, selection }) => {
		if (!roomId || !userId || !username || !position) return;

		// Broadcast to everyone else in the same room
		socket.to(roomId).emit("cursor-position", {
			userId,
			username,
			position,
			selection,
		});
	});

	socket.on("send-changes", ({ roomId, delta, contents }) => {
		if (roomId && typeof contents !== "undefined") {
			roomDocuments.set(roomId, contents);
		}
		socket.broadcast.to(roomId).emit("receive-changes", { delta });
	});

	socket.on("save-document", async ({ roomId, data }) => {
		try {
			if (!roomId || typeof data === "undefined") return;
			roomDocuments.set(roomId, data);
			await Document.findByIdAndUpdate(
				roomId,
				{ data },
				{ upsert: true, new: true },
			);
		} catch (error) {
			console.error("save-document error:", error);
		}
	});

	socket.on(
		"cursor-position-docs",
		({ roomId, socketId, username, range, isTyping }) => {
			console.log("Server received cursor position:", {
				roomId,
				socketId,
				username,
				range,
				isTyping,
			});

			// Broadcast cursor position and typing status to all other users in the room
			socket.to(roomId).emit("cursor-position-docs", {
				socketId,
				username,
				range,
				isTyping: isTyping || false, // Default to false if not provided
			});
		},
	);

	socket.on("clear_board", ({ roomId }) => {
		if (roomId) {
			roomWhiteboards.set(roomId, null);
		}
		socket.to(roomId).emit("clear_board");
	});

	socket.on("undo_action", ({ roomId, imageData }) => {
		if (roomId && typeof imageData === "string") {
			roomWhiteboards.set(roomId, imageData);
		}
		socket.to(roomId).emit("undo_action", { imageData });
	});

	socket.on("save-whiteboard", ({ roomId, imageData }) => {
		if (!roomId) return;
		roomWhiteboards.set(roomId, imageData || null);
	});

	socket.on("get-whiteboard", ({ roomId }) => {
		if (!roomId) return;
		socket.emit("whiteboard-state", {
			imageData: roomWhiteboards.has(roomId) ? roomWhiteboards.get(roomId) : null,
		});
	});

	socket.on("disconnect", () => {
		const { roomId, username } = socket.data || {};

		console.log("User disconnecting:", {
			socketId: socket.id,
			roomId,
			username,
		});

		if (roomId) {
			// Notify other users to remove this user's cursor
			socket.to(roomId).emit("user-cursor-removed", socket.id);
		}
		releaseLocksForSocket(socket, roomId);
		console.log("User disconnected:", socket.id);

		// ✅ Remove user from onlineUsers map
		if (roomId && onlineUsers.has(roomId)) {
			const roomSet = onlineUsers.get(roomId);
			for (const userStr of roomSet) {
				const user = JSON.parse(userStr);
				if (user.id === socket.id || user.username === username) {
					roomSet.delete(userStr);
				}
			}
			const usersArray = [...roomSet].map((u) => JSON.parse(u));
			io.to(roomId).emit("online_users", usersArray);
		}

		// ✅ Typing user cleanup
		if (roomId && username) {
			const roomTypingUsers = typingUsers.get(roomId);
			if (roomTypingUsers && roomTypingUsers.has(username)) {
				clearTimeout(roomTypingUsers.get(username));
				roomTypingUsers.delete(username);
			}
			io.to(roomId).emit("user-left", username);
		}
	});
});

const findOrCreateDocument = async (id, userId) => {
	if (!id) return;
	let doc = await Document.findById(id);
	if (!doc) {
		doc = await Document.create({
			_id: id,
			data: "",
			collaborators: userId ? [{ userId, role: "owner" }] : [],
		});
	}
	return doc;
};

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
