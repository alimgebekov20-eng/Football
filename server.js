const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Render задает порт через переменную окружения, по умолчанию 3000
const PORT = process.env.PORT || 3000;

// Пути к файлам (Render будет хранить их в корне проекта)
const USERS_FILE = path.join(__dirname, 'users.json');
const LEADERBOARD_FILE = path.join(__dirname, 'leaderboard.json');

// ================= ИНИЦИАЛИЗАЦИЯ БАЗ =================
function ensureFiles() {
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '{}');
  if (!fs.existsSync(LEADERBOARD_FILE)) fs.writeFileSync(LEADERBOARD_FILE, '[]');
}

function readJSON(file) {
  try {
    const data = fs.readFileSync(file, 'utf8');
    return JSON.parse(data);
  } catch (e) {
    return file === USERS_FILE ? {} : [];
  }
}

// Атомарная запись (чтобы файл не повредился)
function writeJSON(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

// ================= ХЕШИРОВАНИЕ ПАРОЛЕЙ =================
function hashPassword(password, salt) {
  if (!salt) salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
  return { salt, hash };
}

// ================= СЕССИИ =================
const sessions = {};

// ================= ОГРАНИЧЕНИЕ ЗАПРОСОВ =================
const requestCounts = {};
function isRateLimited(ip) {
  const now = Date.now();
  if (!requestCounts[ip]) requestCounts[ip] = [];
  requestCounts[ip] = requestCounts[ip].filter(t => now - t < 10000);
  if (requestCounts[ip].length > 50) return true; // макс 50 запросов за 10 сек
  requestCounts[ip].push(now);
  return false;
}

// ================= СЕРВЕР =================
const server = http.createServer((req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // Статика
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500);
        return res.end('Ошибка: файл index.html не найден в корне проекта');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  // API
  if (req.url.startsWith('/api/')) {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    if (isRateLimited(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Слишком много запросов. Подождите.' }));
    }

    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let payload = {};
      if (body) {
        try { payload = JSON.parse(body); } catch (e) {}
      }
      handleAPI(req.url, payload, res);
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ================= API ЛОГИКА =================
function handleAPI(route, data, res) {
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (route === '/api/register' && data.username && data.password) {
    if (data.password.length < 8 || data.password.length > 16) {
      return send(400, { error: 'Пароль должен быть от 8 до 16 символов' });
    }
    const users = readJSON(USERS_FILE);
    if (users[data.username.toLowerCase()]) {
      return send(400, { error: 'Это имя уже занято' });
    }
    users[data.username.toLowerCase()] = hashPassword(data.password);
    writeJSON(USERS_FILE, users);
    return send(200, { success: true, message: 'Успешная регистрация' });
  }

  if (route === '/api/login' && data.username && data.password) {
    const users = readJSON(USERS_FILE);
    const user = users[data.username.toLowerCase()];
    if (!user) return send(400, { error: 'Неверное имя или пароль' });

    const { hash } = hashPassword(data.password, user.salt);
    if (hash !== user.hash) return send(400, { error: 'Неверное имя или пароль' });

    const token = crypto.randomBytes(32).toString('hex');
    sessions[token] = data.username;
    return send(200, { success: true, token, username: data.username });
  }

  if (route === '/api/check-auth' && data.token) {
    if (sessions[data.token]) {
      return send(200, { success: true, username: sessions[data.token] });
    }
    return send(401, { error: 'Сессия истекла' });
  }

  if (route === '/api/logout' && data.token) {
    delete sessions[data.token];
    return send(200, { success: true });
  }

  if (route === '/api/leaderboard') {
    const board = readJSON(LEADERBOARD_FILE);
    board.sort((a, b) => a.avg - b.avg);
    const top = board.slice(0, 50);
    const lightTop = top.map(item => ({
      id: item.id,
      user: item.user,
      avg: item.avg,
      best: item.best,
      total: item.total,
      scale: item.scale,
      date: item.date,
      hasReplay: !!item.replay
    }));
    return send(200, lightTop);
  }

  if (route.startsWith('/api/replay/')) {
    const id = route.split('/').pop();
    const board = readJSON(LEADERBOARD_FILE);
    const item = board.find(r => r.id === id);
    if (item && item.replay) {
      return send(200, { success: true, replay: item.replay, scale: item.scale });
    }
    return send(404, { error: 'Повтор не найден' });
  }

  if (route === '/api/publish' && data.token && data.score && data.replay) {
    const username = sessions[data.token];
    if (!username) return send(401, { error: 'Сессия истекла, войдите заново' });

    const board = readJSON(LEADERBOARD_FILE);
    const userScores = board.filter(r => r.user === username);

    if (userScores.length >= 2) {
      return send(400, { error: 'У вас уже 2 опубликованных результата. Сначала удалите один.' });
    }

    const newEntry = {
      id: crypto.randomBytes(8).toString('hex'),
      user: username,
      avg: Math.round(data.score.avg),
      best: Math.round(data.score.best),
      worst: Math.round(data.score.worst),
      total: data.score.total,
      hits: data.score.hits,
      misses: data.score.misses,
      scale: data.score.scale,
      date: Date.now(),
      replay: data.replay
    };

    board.push(newEntry);
    writeJSON(LEADERBOARD_FILE, board);
    return send(200, { success: true, message: 'Успешно опубликовано' });
  }

  if (route === '/api/unpublish' && data.token && data.id) {
    const username = sessions[data.token];
    if (!username) return send(401, { error: 'Сессия истекла' });

    let board = readJSON(LEADERBOARD_FILE);
    const entry = board.find(r => r.id === data.id);
    
    if (!entry) return send(404, { error: 'Запись не найдена' });
    if (entry.user !== username) return send(403, { error: 'Нет прав на удаление' });

    board = board.filter(r => r.id !== data.id);
    writeJSON(LEADERBOARD_FILE, board);
    return send(200, { success: true, message: 'Удалено' });
  }

  return send(404, { error: 'Неизвестный эндпоинт' });
}

// ================= ЗАПУСК =================
ensureFiles();
server.listen(PORT, '0.0.0.0', () => {
  console.log('====================================');
  console.log(`СЕРВЕР ЗАПУЩЕН на порту ${PORT}!`);
  console.log('====================================');
});
