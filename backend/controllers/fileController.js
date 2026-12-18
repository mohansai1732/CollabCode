import { db } from '../config/firebaseAdmin.js';
import { isMember } from './roomController.js';
import { getIO, getYSocketIO } from '../sockets/socketManager.js';

function valid(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const EXT_TO_LANG = {
  js: 'javascript',
  jsx: 'react',
  ts: 'typescript',
  tsx: 'tsx',
  css: 'css',
  json: 'json',
  py: 'python',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  txt: 'text',
};

export function normalizeSafeFilename(rawName) {
  if (typeof rawName !== 'string') return { error: 'Filename is required.' };
  const cleaned = rawName.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\0') || cleaned.includes(':')) {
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
      error: 'Please include a valid file extension (e.g. App.jsx, styles.css, script.js, notes.txt).'
    };
  }
  const ext = parts[parts.length - 1].trim().toLowerCase();
  const allowedExtensions = Object.keys(EXT_TO_LANG);
  if (!allowedExtensions.includes(ext)) {
    return {
      error: `Extension .${ext} is not supported. Supported extensions: ${allowedExtensions.map(e => '.' + e).join(', ')}`
    };
  }
  return { filename: cleaned, ext };
}

function detectLanguage(filename, explicitLang) {
  if (explicitLang && explicitLang !== 'auto') return explicitLang;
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
    if (!valid(roomId)) {
      return res.status(400).json({ message: 'roomId query parameter is required.' });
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
    if (!isMember(roomData, req.userId)) {
      return res.status(403).json({ message: 'You are not a member of this room.' });
    }

    const snapshot = await db.collection('files').where('roomId', '==', actualRoomId).get();

    if (snapshot.empty) {
      // Create initial default file for room if none exist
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
        } else {
          defaultLang = 'javascript';
          defaultFilename = 'main.js';
        }
      }

      const fileRef = db.collection('files').doc();
      const initialFile = {
        roomId,
        filename: defaultFilename,
        language: defaultLang,
        content: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await fileRef.set(initialFile);
      return res.json({ files: [{ id: fileRef.id, ...initialFile }] });
    }

    const files = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    // Sort in memory by createdAt ascending so the primary file is first
    files.sort((a, b) => {
      const timeA = new Date(a.createdAt || 0).getTime();
      const timeB = new Date(b.createdAt || 0).getTime();
      return timeA - timeB;
    });

    return res.json({ files });
  } catch (error) {
    next(error);
  }
}

export async function createFile(req, res, next) {
  try {
    const { roomId, filename, language, content } = req.body;
    if (!valid(roomId) || !valid(filename)) {
      return res.status(400).json({ message: 'roomId and filename are required.' });
    }

    const roomDoc = await db.collection('rooms').doc(roomId).get();
    if (!roomDoc.exists) {
      return res.status(404).json({ message: 'Room not found.' });
    }
    const roomData = roomDoc.data();
    if (!isMember(roomData, req.userId)) {
      return res.status(403).json({ message: 'You are not a member of this room.' });
    }

    const { filename: cleanFilename, error: nameError } = normalizeSafeFilename(filename);
    if (nameError) {
      return res.status(400).json({ message: nameError });
    }

    // Check for duplicate filename in same room
    const existing = await db.collection('files')
      .where('roomId', '==', roomId)
      .where('filename', '==', cleanFilename)
      .get();

    if (!existing.empty) {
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
    const { roomId, filename, language, content } = req.body;

    if (!valid(id)) {
      return res.status(400).json({ message: 'File id is required.' });
    }

    const ref = db.collection('files').doc(id);
    const doc = await ref.get();

    if (!doc.exists) {
      return res.status(404).json({ message: 'File not found.' });
    }

    const existingData = doc.data();
    const targetRoomId = roomId || existingData.roomId;

    if (targetRoomId) {
      const roomDoc = await db.collection('rooms').doc(targetRoomId).get();
      if (!roomDoc.exists || !isMember(roomDoc.data(), req.userId)) {
        return res.status(403).json({ message: 'You are not authorized to update files in this room.' });
      }
    }

    const update = { updatedAt: new Date().toISOString() };

    if (filename !== undefined) {
      const { filename: cleanFilename, error: nameError } = normalizeSafeFilename(String(filename));
      if (nameError) {
        return res.status(400).json({ message: nameError });
      }

      // If renaming, check for conflict
      if (cleanFilename !== existingData.filename && targetRoomId) {
        const dup = await db.collection('files')
          .where('roomId', '==', targetRoomId)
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
      update.language = language;
    }

    if (content !== undefined) {
      update.content = content;
    }

    await ref.update(update);
    const updatedDoc = await ref.get();
    const updatedFile = { id: updatedDoc.id, ...updatedDoc.data() };

    if (targetRoomId && (update.filename !== undefined || update.language !== undefined)) {
      const yio = getYSocketIO();
      const yDoc = yio?.documents?.get(targetRoomId);
      if (yDoc && updatedFile.language) {
        yDoc.transact(() => {
          yDoc.getMap('langs').set(updatedFile.id, updatedFile.language);
        });
      }
      const io = getIO();
      if (io) {
        io.to(`app:${targetRoomId}`).emit('room:file-updated', { roomId: targetRoomId, file: updatedFile });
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
    if (!valid(id)) {
      return res.status(400).json({ message: 'File id is required.' });
    }

    const ref = db.collection('files').doc(id);
    const doc = await ref.get();

    if (!doc.exists) {
      return res.status(404).json({ message: 'File not found.' });
    }

    const fileData = doc.data();
    if (fileData.roomId) {
      const roomDoc = await db.collection('rooms').doc(fileData.roomId).get();
      if (!roomDoc.exists || !isMember(roomDoc.data(), req.userId)) {
        return res.status(403).json({ message: 'You are not authorized to delete files in this room.' });
      }
    }

    await ref.delete();

    if (fileData.roomId) {
      const yio = getYSocketIO();
      const yDoc = yio?.documents?.get(fileData.roomId);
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
        io.to(`app:${fileData.roomId}`).emit('room:file-deleted', { roomId: fileData.roomId, fileId: id });
      }
    }

    return res.json({ ok: true, id });
  } catch (error) {
    next(error);
  }
}
