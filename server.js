const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use((req, res, next) => {
    if (req.path === '/sw.js' || req.path === '/hra.html' || req.path.endsWith('.html')) {
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
    }
    next();
});
app.use(express.static(path.join(__dirname, 'public')));

function sendPublicFile(fileName, req, res) {
    const publicPath = path.join(__dirname, 'public', fileName);
    const rootPath = path.join(__dirname, fileName);
    res.sendFile(publicPath, (publicError) => {
        if (!publicError) return;
        res.sendFile(rootPath, (rootError) => {
            if (rootError) res.status(404).send(`Cannot GET /${fileName}`);
        });
    });
}

app.get('/', (req, res) => res.redirect('/hra.html?online=1'));
app.get('/hra.html', (req, res) => sendPublicFile('hra.html', req, res));
app.get('/public.html', (req, res) => sendPublicFile('public.html', req, res));
app.get('/multiplayer.html', (req, res) => sendPublicFile('multiplayer.html', req, res));
app.get('/sw.js', (req, res) => sendPublicFile('sw.js', req, res));

const SUITS = ['srdce', 'kule', 'listy', 'zaludy'];
const RANKS = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const TURN_TIME_LIMIT = 15;
const REJOIN_GRACE_MS = 30000;
const BOT_NAMES = ['Michael', 'David', 'Martin'];
const rooms = new Map();

function createSessionToken() {
    return crypto.randomBytes(24).toString('hex');
}

function createDeck() {
    const d = [];
    for (const suit of SUITS) {
        for (const rank of RANKS) d.push({ suit, rank });
    }
    for (let i = d.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [d[i], d[j]] = [d[j], d[i]];
    }
    return d;
}

function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return rooms.has(code) ? generateRoomCode() : code;
}

function canPlayCard(room, card) {
    const topCard = room.discardPile[room.discardPile.length - 1];
    if (!topCard) return true;
    if (room.sevenPenalty > 0) return card.rank === '7';
    if (room.acePending) return card.rank === 'A';
    if (card.rank === 'Q') return true;
    return card.suit === room.activeSuit || card.rank === topCard.rank;
}

function drawFromDeck(room) {
    if (room.deck.length === 0) {
        if (room.discardPile.length <= 1) return null;
        const top = room.discardPile.pop();
        room.deck = room.discardPile.sort(() => Math.random() - 0.5);
        room.discardPile = [top];
        room.lastEvent = { type: 'reshuffled' };
    }
    return room.deck.pop();
}

function clearRoomTimer(room) {
    if (room.turnTimer) {
        clearInterval(room.turnTimer);
        room.turnTimer = null;
    }
}

function leaveCurrentRoom(socket) {
    const code = socket.data.roomCode;
    if (!code || !rooms.has(code)) return;
    const room = rooms.get(code);
    const player = room.players.find((p) => p.id === socket.id);
    socket.leave(code);
    socket.data.roomCode = null;
    if (!player) return;
    player.disconnected = true;
    if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
    player.disconnectTimer = setTimeout(() => removePlayerAfterGrace(room, player), REJOIN_GRACE_MS);
    broadcastRoom(room);
}

function endRoomForPlayerLeave(room, player) {
    clearRoomTimer(room);
    const name = player.name || 'Hráč';
    io.to(room.code).except(player.id).emit('mpPlayerLeft', { name });
    io.to(room.code).except(player.id).emit('mpRoomEnded', { name });
    room.players.forEach((p) => {
        const socket = io.sockets.sockets.get(p.id);
        if (socket) {
            socket.leave(room.code);
            socket.data.roomCode = null;
        }
    });
    rooms.delete(room.code);
}

function removePlayerAfterGrace(room, player) {
    if (room.players.includes(player) && player.disconnected) {
        if (room.started) {
            endRoomForPlayerLeave(room, player);
            return;
        }
        room.players = room.players.filter((p) => p !== player);
        delete room.roundVotes[player.id];
        if (room.players.length === 0) {
            clearRoomTimer(room);
            rooms.delete(room.code);
            return;
        }
        if (room.hostId === player.id) room.hostId = room.players[0].id;
        if (room.currentTurnIndex >= room.players.length) room.currentTurnIndex = 0;
        broadcastRoom(room);
    }
}

function broadcastRoom(room) {
    const topCard = room.discardPile[room.discardPile.length - 1] || null;
    const currentPlayer = room.players[room.currentTurnIndex] || null;

    room.players.forEach((p) => {
        io.to(p.id).emit('mpState', {
            code: room.code,
            hostId: room.hostId,
            myPlayerId: p.id,
            started: room.started,
            gameOver: room.gameOver,
            lastWinnerId: room.lastWinnerId,
            deckCount: room.deck.length,
            topCard,
            activeSuit: room.activeSuit,
            sevenPenalty: room.sevenPenalty,
            acePending: room.acePending,
            currentTurnId: currentPlayer ? currentPlayer.id : null,
            turnTimeLeft: room.turnTimeLeft,
            roundVotes: room.roundVotes,
            fillBots: room.fillBots,
            lastEvent: room.lastEvent,
            myHand: p.hand,
            players: room.players.map((pl) => ({
                id: pl.id,
                name: pl.name,
                avatar: pl.avatar,
                cardCount: pl.hand.length,
                finished: pl.finished,
                isBot: pl.isBot === true,
                botIndex: pl.botIndex || 0
            }))
        });
    });
}

function finishRound(room, winnerIdx) {
    clearRoomTimer(room);
    room.gameOver = true;
    room.lastWinnerId = room.players[winnerIdx]?.id || null;
    room.roundVotes = {};
    room.players.forEach((p) => {
        if (p.isBot) room.roundVotes[p.id] = room.players.filter((pl) => !pl.finished).length > 1 ? 'continue' : 'new';
    });
    room.lastEvent = { type: 'gameOver', winnerId: room.lastWinnerId };
    broadcastRoom(room);
}

function checkRoundOver(room) {
    for (let i = 0; i < room.players.length; i++) {
        const p = room.players[i];
        if (p.hand.length === 0 && !p.finished) {
            p.finished = true;
            room.finishedOrder.push(i);
            const activeCount = room.players.filter((pl) => !pl.finished).length;
            if (room.finishedOrder.length === 1 || activeCount <= 1) {
                finishRound(room, i);
                return true;
            }
        }
    }
    return false;
}

function advanceTurn(room) {
    const activeCount = room.players.filter((p) => !p.finished).length;
    if (activeCount <= 1) {
        finishRound(room, room.finishedOrder[0] ?? 0);
        return;
    }
    for (let step = 1; step <= room.players.length; step++) {
        const candidate = (room.currentTurnIndex + step) % room.players.length;
        if (!room.players[candidate].finished) {
            room.currentTurnIndex = candidate;
            break;
        }
    }
    startRoomTurnTimer(room);
    broadcastRoom(room);
}

function performDrawForPlayer(room, playerIdx, isTimeout = false) {
    const p = room.players[playerIdx];
    if (!p) return;
    const toDraw = room.sevenPenalty > 0 ? room.sevenPenalty : 1;
    const hadPenalty = room.sevenPenalty > 0;
    let drawn = 0;
    for (let i = 0; i < toDraw; i++) {
        const c = drawFromDeck(room);
        if (c) {
            p.hand.push(c);
            drawn++;
        }
    }
    room.sevenPenalty = 0;
    room.lastEvent = {
        type: hadPenalty ? 'drewPenalty' : 'drewOne',
        actorId: p.id,
        actorName: p.name,
        count: drawn,
        isTimeout
    };
    advanceTurn(room);
}

function startRoomTurnTimer(room) {
    clearRoomTimer(room);
    if (!room.started || room.gameOver) return;
    const currentPlayer = room.players[room.currentTurnIndex];
    room.turnTimeLeft = currentPlayer?.isBot
        ? Math.floor(Math.random() * 3) + 2
        : TURN_TIME_LIMIT;

    room.turnTimer = setInterval(() => {
        if (!room.started || room.gameOver) {
            clearRoomTimer(room);
            return;
        }
        room.turnTimeLeft -= 1;
        if (room.turnTimeLeft <= 0) {
            clearRoomTimer(room);
            const idx = room.currentTurnIndex;
            const p = room.players[idx];
            if (!p) return;

            const playableIdx = p.hand.findIndex((c) => canPlayCard(room, c));
            if (playableIdx !== -1) {
                const card = p.hand[playableIdx];
                const chosenSuit = card.rank === 'Q' ? (p.hand.find((_, i) => i !== playableIdx)?.suit || card.suit) : card.suit;
                applyPlayCard(room, idx, playableIdx, chosenSuit, true);
            } else if (room.acePending) {
                room.acePending = false;
                room.lastEvent = { type: 'stoodTurn', actorId: p.id, actorName: p.name, isTimeout: true };
                advanceTurn(room);
            } else {
                performDrawForPlayer(room, idx, true);
            }
        } else {
            io.to(room.code).emit('mpTimer', { turnTimeLeft: room.turnTimeLeft });
        }
    }, 1000);
}

function addBotsToRoom(room) {
    if (!room.fillBots) return;
    const botCount = 4 - room.players.length;
    for (let i = 0; i < botCount; i++) {
        const botIndex = room.players.filter((p) => p.isBot).length + 1;
        room.players.push({
            id: `bot-${room.code}-${botIndex}`,
            name: BOT_NAMES[(botIndex - 1) % BOT_NAMES.length],
            avatar: '🤖',
            hand: [],
            finished: false,
            sessionToken: null,
            disconnected: false,
            disconnectTimer: null,
            isBot: true,
            botIndex
        });
    }
}

function resetAndStartRoom(room) {
    clearRoomTimer(room);
    if (!room.players.some((p) => p.isBot)) addBotsToRoom(room);
    room.deck = createDeck();
    room.discardPile = [];
    room.sevenPenalty = 0;
    room.acePending = false;
    room.gameOver = false;
    room.lastWinnerId = null;
    room.finishedOrder = [];
    room.roundVotes = {};
    room.restartRequest = null;
    room.started = true;
    room.currentTurnIndex = 0;
    room.players.forEach((p) => {
        p.hand = [];
        p.finished = false;
        for (let i = 0; i < 4; i++) p.hand.push(room.deck.pop());
    });
    const firstCard = room.deck.pop();
    room.discardPile.push(firstCard);
    room.activeSuit = firstCard.suit;
    room.lastEvent = { type: 'gameStarted' };
    startRoomTurnTimer(room);
    broadcastRoom(room);
}

function applyPlayCard(room, playerIdx, cardIndex, chosenSuit, isTimeout = false) {
    const p = room.players[playerIdx];
    const card = p.hand[cardIndex];
    if (!card || !canPlayCard(room, card)) return;

    p.hand.splice(cardIndex, 1);
    room.discardPile.push(card);

    if (card.rank === '7') {
        room.acePending = false;
        room.sevenPenalty += 2;
        room.activeSuit = card.suit;
    } else if (card.rank === 'A') {
        room.sevenPenalty = 0;
        room.acePending = true;
        room.activeSuit = card.suit;
    } else if (card.rank === 'Q') {
        room.sevenPenalty = 0;
        room.acePending = false;
        room.activeSuit = SUITS.includes(chosenSuit) ? chosenSuit : card.suit;
    } else {
        room.sevenPenalty = 0;
        room.acePending = false;
        room.activeSuit = card.suit;
    }

    room.lastEvent = {
        type: 'playedCard',
        actorId: p.id,
        actorName: p.name,
        card,
        activeSuit: room.activeSuit,
        sevenPenalty: room.sevenPenalty,
        isTimeout
    };

    if (checkRoundOver(room)) return;
    advanceTurn(room);
}

io.on('connection', (socket) => {
    socket.on('createRoom', ({ name, avatar } = {}) => {
        leaveCurrentRoom(socket);
        const code = generateRoomCode();
        const sessionToken = createSessionToken();
        const room = {
            code,
            hostId: socket.id,
            started: false,
            gameOver: false,
            lastWinnerId: null,
            deck: [],
            discardPile: [],
            activeSuit: null,
            sevenPenalty: 0,
            acePending: false,
            finishedOrder: [],
            currentTurnIndex: 0,
            turnTimeLeft: TURN_TIME_LIMIT,
            turnTimer: null,
            roundVotes: {},
            restartRequest: null,
            fillBots: false,
            lastEvent: { type: 'lobbyCreated' },
            players: [{
                id: socket.id,
                name: (name || 'Hráč').toString().slice(0, 16),
                avatar: avatar || '🧑',
                hand: [],
                finished: false,
                sessionToken,
                disconnected: false,
                disconnectTimer: null
            }]
        };
        rooms.set(code, room);
        socket.join(code);
        socket.data.roomCode = code;
        socket.emit('mpSession', { token: sessionToken, code, playerId: socket.id });
        broadcastRoom(room);
    });

    socket.on('joinRoom', ({ code, name, avatar } = {}) => {
        leaveCurrentRoom(socket);
        const cleanCode = (code || '').toString().trim().toUpperCase();
        const room = rooms.get(cleanCode);
        if (!room) return socket.emit('mpError', 'Místnost s tímto kódem neexistuje.');
        if (room.started) return socket.emit('mpError', 'Hra v této místnosti už běží.');
        if (room.players.length >= 4) return socket.emit('mpError', 'Místnost je plná (max 4 hráči).');

        const sessionToken = createSessionToken();
        room.players.push({
            id: socket.id,
            name: (name || 'Hráč').toString().slice(0, 16),
            avatar: avatar || '😎',
            hand: [],
            finished: false,
            sessionToken,
            disconnected: false,
            disconnectTimer: null
        });
        socket.join(cleanCode);
        socket.data.roomCode = cleanCode;
        socket.emit('mpSession', { token: sessionToken, code: cleanCode, playerId: socket.id });
        broadcastRoom(room);
    });

    socket.on('setFillBots', ({ enabled } = {}) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || room.hostId !== socket.id || room.started) return;
        room.fillBots = enabled === true;
        broadcastRoom(room);
    });

    socket.on('startGame', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room) {
            socket.emit('mpStartResult', { ok: false, error: 'Místnost již neexistuje.' });
            return;
        }
        if (room.hostId !== socket.id) {
            socket.emit('mpStartResult', { ok: false, error: 'Pouze host může spustit hru.' });
            return;
        }
        if (room.players.length < 2) {
            socket.emit('mpStartResult', { ok: false, error: 'Potřebuješ alespoň dva hráče.' });
            return;
        }
        resetAndStartRoom(room);
        socket.emit('mpStartResult', { ok: true });
    });

    socket.on('leaveGame', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room) return;
        const player = room.players.find((p) => p.id === socket.id);
        if (!player) return;
        endRoomForPlayerLeave(room, player);
    });

    socket.on('playCard', ({ cardIndex, chosenSuit } = {}) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || !room.started || room.gameOver) return;
        const idx = room.currentTurnIndex;
        const p = room.players[idx];
        if (!p || p.id !== socket.id || p.finished) return;
        applyPlayCard(room, idx, cardIndex, chosenSuit, false);
    });

    socket.on('drawCard', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || !room.started || room.gameOver) return;
        const idx = room.currentTurnIndex;
        const p = room.players[idx];
        if (!p || p.id !== socket.id || p.finished || room.acePending) return;
        performDrawForPlayer(room, idx, false);
    });

    socket.on('stand', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || !room.started || room.gameOver) return;
        const idx = room.currentTurnIndex;
        const p = room.players[idx];
        if (!p || p.id !== socket.id || p.finished || !room.acePending) return;
        room.acePending = false;
        room.lastEvent = { type: 'stoodTurn', actorId: p.id, actorName: p.name, isTimeout: false };
        advanceTurn(room);
    });

    socket.on('requestRestart', () => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || !room.started || room.gameOver || room.restartRequest) return;
        const requester = room.players.find((p) => p.id === socket.id);
        if (!requester) return;
        room.restartRequest = {
            requesterId: socket.id,
            requesterName: requester.name,
            votes: { [socket.id]: 'yes' }
        };
        room.players.forEach((p) => {
            if (p.isBot) room.restartRequest.votes[p.id] = 'yes';
            io.to(p.id).emit('mpRestartRequest', {
                requesterId: socket.id,
                requesterName: requester.name,
                isRequester: p.id === socket.id
            });
        });
    });

    socket.on('respondRestart', ({ choice } = {}) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || !room.restartRequest || (choice !== 'yes' && choice !== 'no')) return;
        if (!room.players.some((p) => p.id === socket.id)) return;
        room.restartRequest.votes[socket.id] = choice;
        const allVoted = room.players.every((p) => room.restartRequest.votes[p.id]);
        if (!allVoted) {
            io.to(room.code).emit('mpRestartVote', { playerId: socket.id, choice });
            return;
        }
        const allYes = room.players.every((p) => room.restartRequest.votes[p.id] === 'yes');
        if (allYes) {
            resetAndStartRoom(room);
        } else {
            room.restartRequest = null;
            io.to(room.code).emit('mpRestartResult', { accepted: false });
        }
    });

    socket.on('voteRound', ({ choice } = {}) => {
        const room = rooms.get(socket.data.roomCode);
        if (!room || !room.gameOver) return;
        if (choice !== 'continue' && choice !== 'new') return;
        room.roundVotes[socket.id] = choice;

        const is1v1 = room.players.length <= 2;
        if (is1v1) {
            // 1v1 restart immediately
            room.started = false;
            room.gameOver = false;
            broadcastRoom(room);
            return;
        }

        const total = room.players.length;
        const votes = Object.values(room.roundVotes);
        if (votes.length >= total) {
            const cont = votes.filter((v) => v === 'continue').length;
            const nw = votes.filter((v) => v === 'new').length;
            const remaining = room.players.filter((p) => !p.finished);
            if (cont > nw && remaining.length > 1) {
                room.gameOver = false;
                room.roundVotes = {};
                room.lastEvent = { type: 'continued' };
                advanceTurn(room);
            } else {
                room.started = false;
                room.gameOver = false;
                room.roundVotes = {};
                broadcastRoom(room);
            }
        } else {
            broadcastRoom(room);
        }
    });

    socket.on('rejoinRoom', ({ code, token } = {}) => {
        const cleanCode = (code || '').toString().trim().toUpperCase();
        if (socket.data.roomCode && socket.data.roomCode !== cleanCode) leaveCurrentRoom(socket);
        const room = rooms.get(cleanCode);
        if (!room || !token) return socket.emit('mpError', 'Reconnect token není platný.');
        const player = room.players.find((p) => p.sessionToken === token);
        if (!player) return socket.emit('mpError', 'Hráč již není v této místnosti.');
        if (player.disconnectTimer) {
            clearTimeout(player.disconnectTimer);
            player.disconnectTimer = null;
        }
        const oldId = player.id;
        player.id = socket.id;
        player.disconnected = false;
        socket.join(cleanCode);
        socket.data.roomCode = cleanCode;
        if (room.hostId === oldId) room.hostId = socket.id;
        if (room.roundVotes[oldId]) {
            room.roundVotes[socket.id] = room.roundVotes[oldId];
            delete room.roundVotes[oldId];
        }
        socket.emit('mpSession', { token, code: cleanCode, playerId: socket.id });
        broadcastRoom(room);
    });

    socket.on('disconnect', () => {
        const code = socket.data.roomCode;
        if (!code || !rooms.has(code)) return;
        const room = rooms.get(code);
        const player = room.players.find((p) => p.id === socket.id);
        if (!player) return;
        player.disconnected = true;
        if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
        player.disconnectTimer = setTimeout(() => removePlayerAfterGrace(room, player), REJOIN_GRACE_MS);
        broadcastRoom(room);
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Prší server běží na http://localhost:${PORT}`));
