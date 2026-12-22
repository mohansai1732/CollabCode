import { db } from '../config/firebaseAdmin.js';
import { isRoomMember, getIO, getYSocketIO } from '../sockets/socketManager.js';
import {
  EXT_TO_LANG,
  MAX_FILE_CONTENT_BYTES,
  MAX_ROOM_FILES,
  isValidLanguage,
  validId,
} from '../utils/validation.js';

function valid(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function normalizeSafeFilename(rawName) {
  if (typeof rawName !== 'string') return { error: 'Filename is required.' };
  const cleaned = rawName.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.length > 260 || cleaned.startsWith('/') || cleaned.includes('\0') || cleaned.includes(':')) {
    return { error: 'Invalid file path.' };
  }
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg === 'node_modules')) {
    return { error: 'Invalid folder or filename segment.' };
  }
  const baseName = segments[segments.length - 1];
  const parts = baseName.split('.');
  if (parts.length < 2 || !parts[parts.length - 1].trim()) {
    return {
      error: 'Please include a valid file extension (e.g. App.jsx, styles.css, script.js, notes.txt).',
    };
  }
  const ext = parts[parts.length - 1].trim().toLowerCase();
  const allowedExtensions = Object.keys(EXT_TO_LANG);
  if (!allowedExtensions.includes(ext)) {
    return {
      error: `Extension .${ext} is not supported. Supported extensions: ${allowedExtensions.map((e) => '.' + e).join(', ')}`,
    };
  }
  return { filename: cleaned, ext };
}

function detectLanguage(filename, explicitLang) {
  if (explicitLang && explicitLang !== 'auto' && isValidLanguage(explicitLang)) {
    return explicitLang.trim().toLowerCase();
  }
  if (!filename) return 'javascript';
  const parts = filename.split('.');
  if (parts.length > 1) {
    const ext = parts.pop().toLowerCase();
    if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
  }
  return 'javascript';
}

export async function listFiles(req, res, next) {
  try {
    const { roomId } = req.query;
    if (!validId(roomId)) {
      return res.status(400).json({ message: 'Valid roomId query parameter is required.' });
    }

    let roomDoc = await db.collection('rooms').doc(roomId).get();
    let actualRoomId = roomId;
    if (!roomDoc.exists) {
      const upper = roomId.toUpperCase();
      const lower = roomId.toLowerCase();
      if (roomId !== upper) {
        const uDoc = await db.collection('rooms').doc(upper).get();
        if (uDoc.exists) { roomDoc = uDoc; actualRoomId = upper; }
      }
      if (!roomDoc.exists && roomId !== lower) {
        const lDoc = await db.collection('rooms').doc(lower).get();
        if (lDoc.exists) { roomDoc = lDoc; actualRoomId = lower; }
      }
    }

    if (!roomDoc.exists) {
      return res.status(404).json({ message: 'Room not found.' });
    }
    const roomData = roomDoc.data();
    if (!isRoomMember(roomData, req.userId)) {
      return res.status(403).json({ message: 'You are not a member of this room.' });
    }

    const snapshot = await db.collection('files').where('roomId', '==', actualRoomId).get();

    if (snapshot.empty) {
      let defaultLang = 'javascript';
      let defaultFilename = 'main.js';

      if (roomData?.language) {
        const rLang = String(roomData.language).toLowerCase();
        if (['javascript', 'js'].includes(rLang)) {
          defaultLang = 'javascript';
          defaultFilename = 'main.js';
        } else if (['python', 'py'].includes(rLang)) {
          defaultLang = 'python';
          defaultFilename = 'main.py';
        } else if (['cpp', 'c++', 'cpp14', 'cpplatest'].includes(rLang)) {
          defaultLang = 'cpp';
          defaultFilename = 'main.cpp';
        } else if (['c'].includes(rLang)) {
          defaultLang = 'c';
          defaultFilename = 'main.c';
        } else if (['java', 'java11', 'javalatest'].includes(rLang)) {
          defaultLang = 'java';
          defaultFilename = 'Main.java';
        }
      }

      const fileRef = db.collection('files').doc();
      const initialFile = {
        roomId: actualRoomId,
        filename: defaultFilename,
        language: defaultLang,
        content: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await fileRef.set(initialFile);
      return res.json({ files: [{ id: fileRef.id, ...initialFile }] });
    }

    const files = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    files.sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

    return res.json({ files });
  } catch (error) {
    next(error);
  }
}

export async function createFile(req, res, next) {
  try {
    const { roomId, filename, language, content } = req.body || {};
    if (!validId(roomId) || !valid(filename)) {
      return res.status(400).json({ message: 'Valid roomId and filename are required.' });
    }
    if (content !== undefined && typeof content !== 'string') {
      return res.status(400).json({ message: 'File content must be a string.' });
    }
    if (typeof content === 'string' && Buffer.byteLength(content, 'utf8') > MAX_FILE_CONTENT_BYTES) {
      return res.status(413).json({ message: `File content exceeds maximum size of ${MAX_FILE_CONTENT_BYTES} bytes.` });
    }
    if (language !== undefined && language !== 'auto' && !isValidLanguage(language)) {
      return res.status(400).json({ message: 'Unsupported file language.' });
    }

    const roomDoc = await db.collection('rooms').doc(roomId).get();
    if (!roomDoc.exists) {
      return res.status(404).json({ message: 'Room not found.' });
    }
    if (!isRoomMember(roomDoc.data(), req.userId)) {
      return res.status(403).json({ message: 'You are not a member of this room.' });
    }

    const { filename: cleanFilename, error: nameError } = normalizeSafeFilename(filename);
    if (nameError) {
      return res.status(400).json({ message: nameError });
    }

    const roomFiles = await db.collection('files').where('roomId', '==', roomId).get();
    if (roomFiles.size >= MAX_ROOM_FILES) {
      return res.status(400).json({ message: `Room file limit reached (max ${MAX_ROOM_FILES} files).` });
    }
    if (roomFiles.docs.some((doc) => doc.data()?.filename === cleanFilename)) {
      return res.status(400).json({ message: `A file named "${cleanFilename}" already exists in this room.` });
    }

    const lang = detectLanguage(cleanFilename, language);
    const ref = db.collection('files').doc();
    const file = {
      roomId,
      filename: cleanFilename,
      language: lang,
      content: typeof content === 'string' ? content : '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await ref.set(file);
    const createdFile = { id: ref.id, ...file };

    // Initialize in active server Y.Doc once so clients do not double-insert initial template
    const yio = getYSocketIO();
    const yDoc = yio?.documents?.get(roomId);
    if (yDoc) {
      yDoc.transact(() => {
        const langs = yDoc.getMap('langs');
        langs.set(ref.id, lang);
        const ytext = yDoc.getText(ref.id);
        if (ytext.length === 0 && createdFile.content) {
          ytext.insert(0, createdFile.content);
        }
      });
    }

    const io = getIO();
    if (io) {
      io.to(`app:${roomId}`).emit('room:file-created', { roomId, file: createdFile });
    }

    return res.status(201).json({ file: createdFile });
  } catch (error) {
    next(error);
  }
}

export async function updateFile(req, res, next) {
  try {
    const { id } = req.params;
    const { roomId, filename, language, content } = req.body || {};

    if (!validId(id)) {
      return res.status(400).json({ message: 'Valid file id is required.' });
    }
    if (content !== undefined && typeof content !== 'string') {
      return res.status(400).json({ message: 'File content must be a string.' });
    }
    if (typeof content === 'string' && Buffer.byteLength(content, 'utf8') > MAX_FILE_CONTENT_BYTES) {
      return res.status(413).json({ message: `File content exceeds maximum size of ${MAX_FILE_CONTENT_BYTES} bytes.` });
    }
    if (language !== undefined && !isValidLanguage(language)) {
      return res.status(400).json({ message: 'Unsupported file language.' });
    }

    const ref = db.collection('files').doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      return res.status(404).json({ message: 'File not found.' });
    }

    const existingData = doc.data() || {};
    const ownerRoomId = existingData.roomId;

    // Always authorize against the file's persisted roomId (never client-supplied roomId).
    if (!validId(ownerRoomId)) {
      return res.status(403).json({ message: 'File is not associated with a valid room.' });
    }
    if (roomId !== undefined && roomId !== ownerRoomId) {
      return res.status(403).json({ message: 'File does not belong to the specified room.' });
    }

    const roomDoc = await db.collection('rooms').doc(ownerRoomId).get();
    if (!roomDoc.exists || !isRoomMember(roomDoc.data(), req.userId)) {
      return res.status(403).json({ message: 'You are not authorized to update files in this room.' });
    }

    const update = { updatedAt: new Date().toISOString() };

    if (filename !== undefined) {
      const { filename: cleanFilename, error: nameError } = normalizeSafeFilename(String(filename));
      if (nameError) {
        return res.status(400).json({ message: nameError });
      }

      if (cleanFilename !== existingData.filename) {
        const dup = await db.collection('files')
          .where('roomId', '==', ownerRoomId)
          .where('filename', '==', cleanFilename)
          .get();

        if (!dup.empty && dup.docs[0].id !== id) {
          return res.status(400).json({ message: `A file named "${cleanFilename}" already exists in this room.` });
        }
      }

      update.filename = cleanFilename;
      if (!language) {
        update.language = detectLanguage(cleanFilename, existingData.language);
      }
    }

    if (language !== undefined) {
      update.language = language.trim().toLowerCase();
    }

    if (content !== undefined) {
      update.content = content;
    }

    await ref.update(update);
    const updatedDoc = await ref.get();
    const updatedFile = { id: updatedDoc.id, ...updatedDoc.data() };

    if (update.filename !== undefined || update.language !== undefined) {
      const yio = getYSocketIO();
      const yDoc = yio?.documents?.get(ownerRoomId);
      if (yDoc && updatedFile.language) {
        yDoc.transact(() => {
          yDoc.getMap('langs').set(updatedFile.id, updatedFile.language);
        });
      }
      const io = getIO();
      if (io) {
        io.to(`app:${ownerRoomId}`).emit('room:file-updated', { roomId: ownerRoomId, file: updatedFile });
      }
    }

    return res.json({ file: updatedFile });
  } catch (error) {
    next(error);
  }
}

export async function deleteFile(req, res, next) {
  try {
    const { id } = req.params;
    if (!validId(id)) {
      return res.status(400).json({ message: 'Valid file id is required.' });
    }

    const ref = db.collection('files').doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      return res.status(404).json({ message: 'File not found.' });
    }

    const fileData = doc.data() || {};
    const ownerRoomId = fileData.roomId;
    if (!validId(ownerRoomId)) {
      return res.status(403).json({ message: 'File is not associated with a valid room.' });
    }

    const roomDoc = await db.collection('rooms').doc(ownerRoomId).get();
    if (!roomDoc.exists || !isRoomMember(roomDoc.data(), req.userId)) {
      return res.status(403).json({ message: 'You are not authorized to delete files in this room.' });
    }

    await ref.delete();

    const yio = getYSocketIO();
    const yDoc = yio?.documents?.get(ownerRoomId);
    if (yDoc) {
      yDoc.transact(() => {
        yDoc.getMap('langs').delete(id);
        const ytext = yDoc.getText(id);
        if (ytext.length > 0) {
          ytext.delete(0, ytext.length);
        }
      });
    }
    const io = getIO();
    if (io) {
      io.to(`app:${ownerRoomId}`).emit('room:file-deleted', { roomId: ownerRoomId, fileId: id });
    }

    return res.json({ ok: true, id });
  } catch (error) {
    next(error);
  }
}
