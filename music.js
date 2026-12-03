const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType
} = require('@discordjs/voice');
const { spawn } = require('child_process');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
const {
  attachAudioPlayer,
  getVoiceConnection,
  isVoiceReady
} = require('./voiceStay');

const ytdlpBinary = path.join(
  process.cwd(),
  'node_modules',
  'yt-dlp-exec',
  'bin',
  process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
);

const player = createAudioPlayer({
  behaviors: {
    noSubscriber: NoSubscriberBehavior.Play
  }
});

attachAudioPlayer(player);

const queue = [];
const recentAutoQueries = [];
let currentTrack = null;
let lastGoodTrack = null;
let activeChannel = null;
let activeFfmpeg = null;
let activeYtdlp = null;
let playingSince = 0;
let isAdvancing = false;

// 'off' | 'track' | 'queue'
let loopMode = 'off';
let autoPlay = false;

const VIBE_POOL = [
  {
    keywords: ['wave to earth', 'w2e', 'seasons', 'love.', 'bad', 'annie', 'homesick', 'sunny days'],
    queries: [
      'wave to earth seasons',
      'wave to earth bad',
      'wave to earth love',
      'korean indie chill acoustic'
    ]
  },
  {
    keywords: ['newjeans', 'njz', 'k-pop', 'kpop'],
    queries: [
      'newjeans ditto',
      'newjeans attention',
      'chill korean rnb'
    ]
  },
  {
    keywords: ['lofi', 'lo-fi', 'chill', 'study', 'ambient'],
    queries: [
      'lofi hip hop chill beats',
      'late night lofi chill'
    ]
  }
];

function killActiveProcesses() {
  if (activeYtdlp && !activeYtdlp.killed) {
    activeYtdlp.kill('SIGKILL');
    activeYtdlp = null;
  }
  if (activeFfmpeg && !activeFfmpeg.killed) {
    activeFfmpeg.kill('SIGKILL');
    activeFfmpeg = null;
  }
}

function shuffleArray(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function isSoundCloudPlaylistUrl(input) {
  return /^https?:\/\/(www\.|m\.|on\.)?soundcloud\.com\/[^/]+\/sets\/[^/?#]+/i.test(input.trim());
}

function isSoundCloudUrl(input) {
  return /^https?:\/\/(www\.|m\.|on\.)?soundcloud\.com\//i.test(input.trim());
}

function isDirectAudioUrl(input) {
  return /^https?:\/\/.+\.(mp3|ogg|wav|m4a|flac)(\?.*)?$/i.test(input.trim());
}

function runYtdlpJson(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ytdlpBinary, [
      ...args,
      '--dump-single-json',
      '--no-warnings',
      '--no-check-certificates'
    ]);

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => reject(err));

    proc.on('close', (code) => {
      if (!stdout.trim()) {
        return reject(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`Failed to parse yt-dlp metadata: ${err.message}`));
      }
    });
  });
}

function formatTrackTitle(info, fallback) {
  const title = (info?.title || '').trim();
  const uploader = (info?.uploader || info?.artist || '').trim();
  if (title && uploader && !title.toLowerCase().includes(uploader.toLowerCase())) {
    return `${uploader} - ${title}`;
  }
  return title || fallback;
}

async function resolveSoundCloudInput(input, requestedBy, options = {}) {
  const trimmed = input.trim();

  if (isSoundCloudPlaylistUrl(trimmed)) {
    const data = await runYtdlpJson([trimmed, '--flat-playlist']);
    const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
    const playlistName = (data?.title || 'SoundCloud Playlist').trim();

    let tracks = rawEntries
      .map((entry) => {
        const entryUrl = entry?.webpage_url || entry?.url;
        if (!entryUrl) return null;
        const fullUrl = entryUrl.startsWith('http')
          ? entryUrl
          : `https://soundcloud.com/${entryUrl.replace(/^\/+/, '')}`;
        return {
          title: formatTrackTitle(entry, 'SoundCloud Track'),
          url: fullUrl,
          searchQuery: `${playlistName} ${entry?.title || ''}`.trim(),
          requestedBy,
          playlistName,
          isDirectAudio: false,
          isToneTest: false,
          isAutoPlay: Boolean(options.isAutoPlay)
        };
      })
      .filter(Boolean);

    if (!tracks.length) {
      throw new Error('Could not find any playable tracks in that SoundCloud playlist.');
    }

    if (options.shuffle) {
      tracks = shuffleArray(tracks);
    }

    return { playlistName, tracks };
  }

  const target = isSoundCloudUrl(trimmed) ? trimmed : `scsearch1:${trimmed}`;
  const info = await runYtdlpJson([target, '--no-playlist']);
  const firstEntry = Array.isArray(info?.entries) ? info.entries[0] : info;
  const resolvedUrl = firstEntry?.webpage_url || firstEntry?.url || target;

  return {
    playlistName: null,
    tracks: [
      {
        title: formatTrackTitle(firstEntry, trimmed),
        url: resolvedUrl,
        searchQuery: trimmed,
        requestedBy,
        playlistName: null,
        isDirectAudio: false,
        isToneTest: false,
        isAutoPlay: Boolean(options.isAutoPlay)
      }
    ]
  };
}

function spawnPcmFfmpeg(inputArgs) {
  const ffmpeg = spawn(ffmpegPath, [
    ...inputArgs,
    '-analyzeduration', '0',
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  activeFfmpeg = ffmpeg;

  ffmpeg.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[ffmpeg stderr]:', msg);
  });

  ffmpeg.on('error', (err) => {
    console.error('[ffmpeg spawn error]:', err);
  });

  ffmpeg.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[ffmpeg exited]: code=${code} signal=${signal}`);
    }
  });

  return ffmpeg.stdout;
}

function createToneFfmpegStream(seconds = 8) {
  killActiveProcesses();
  return spawnPcmFfmpeg([
    '-f', 'lavfi',
    '-i', `sine=frequency=440:duration=${seconds}`
  ]);
}

function createDirectUrlFfmpegStream(inputUrl) {
  killActiveProcesses();
  return spawnPcmFfmpeg([
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '5',
    '-user_agent', 'Mozilla/5.0',
    '-i', inputUrl
  ]);
}

function createYtdlpPipeStream(target) {
  killActiveProcesses();

  const ytdlp = spawn(ytdlpBinary, [
    target,
    '-f', 'bestaudio/best',
    '--no-playlist',
    '--no-check-certificates',
    '-o', '-',
    '--quiet',
    '--no-warnings'
  ]);

  activeYtdlp = ytdlp;

  ytdlp.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[yt-dlp stderr]:', msg);
  });

  ytdlp.on('error', (err) => {
    console.error('[yt-dlp spawn error]:', err);
  });

  ytdlp.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[yt-dlp exited]: code=${code} signal=${signal}`);
    }
  });

  const ffmpeg = spawn(ffmpegPath, [
    '-i', 'pipe:0',
    '-analyzeduration', '0',
    '-loglevel', 'warning',
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    'pipe:1'
  ]);

  activeFfmpeg = ffmpeg;

  ytdlp.stdout.on('error', (err) => {
    console.error('[yt-dlp stdout error]:', err);
  });

  ytdlp.stdout.pipe(ffmpeg.stdin);

  ffmpeg.stdin.on('error', () => {});

  ffmpeg.stderr.on('data', (chunk) => {
    const msg = chunk.toString().trim();
    if (msg) console.error('[ffmpeg stderr]:', msg);
  });

  ffmpeg.on('error', (err) => {
    console.error('[ffmpeg spawn error]:', err);
  });

  ffmpeg.on('close', (code, signal) => {
    if (code && code !== 0 && signal !== 'SIGKILL') {
      console.error(`[ffmpeg exited]: code=${code} signal=${signal}`);
    }
  });

  return ffmpeg.stdout;
}

function buildAutoPlayTrack(seedTrack) {
  if (!seedTrack || seedTrack.isToneTest) return null;

  const text = `${seedTrack.title || ''} ${seedTrack.searchQuery || ''}`.toLowerCase();
  const matched = VIBE_POOL.find((group) =>
    group.keywords.some((kw) => text.includes(kw))
  );

  const pool = matched
    ? matched.queries
    : [seedTrack.searchQuery || seedTrack.title].filter(Boolean);

  const nextQuery =
    pool.find((q) => !recentAutoQueries.includes(q.toLowerCase())) ||
    pool[Math.floor(Math.random() * pool.length)];

  if (!nextQuery) return null;

  recentAutoQueries.push(nextQuery.toLowerCase());
  if (recentAutoQueries.length > 10) recentAutoQueries.shift();

  return {
    title: `AutoPlay: ${nextQuery}`,
    url: null,
    searchQuery: nextQuery,
    requestedBy: 'AutoPlay',
    playlistName: null,
    isDirectAudio: false,
    isToneTest: false,
    isAutoPlay: true
  };
}

async function playNext() {
  if (isAdvancing) return;
  isAdvancing = true;

  try {
    if (queue.length === 0 && autoPlay && lastGoodTrack) {
      const autoTrack = buildAutoPlayTrack(lastGoodTrack);
      if (autoTrack) {
        queue.push(autoTrack);
      }
    }

    if (queue.length === 0) {
      currentTrack = null;
      killActiveProcesses();
      player.stop(true);
      return;
    }

    currentTrack = queue.shift();
    console.log(`[Music] Starting: ${currentTrack.title}`);

    const connection = getVoiceConnection();
    if (!connection) {
      throw new Error('Bot is not connected to voice channel 1409163859939557429.');
    }

    if (!isVoiceReady()) {
      console.log('[Music] Waiting for voice connection to become READY...');
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    let pcmStream;
    if (currentTrack.isToneTest) {
      pcmStream = createToneFfmpegStream(8);
    } else if (currentTrack.isDirectAudio) {
      pcmStream = createDirectUrlFfmpegStream(currentTrack.url);
    } else {
      const target = currentTrack.url || `scsearch1:${currentTrack.searchQuery}`;
      pcmStream = createYtdlpPipeStream(target);
    }

    const resource = createAudioResource(pcmStream, {
      inputType: StreamType.Raw,
      inlineVolume: true
    });

    resource.volume?.setVolume(1.0);
    attachAudioPlayer(player);
    player.play(resource);

    if (activeChannel) {
      activeChannel.send(`Now playing: **${currentTrack.title}**`).catch(() => {});
    }
  } catch (err) {
    console.error('[Music Stream Error]:', err);
    if (activeChannel && currentTrack) {
      activeChannel
        .send(`Skipped **${currentTrack.title}**: \`${err.message.slice(0, 180)}\``)
        .catch(() => {});
    }
    currentTrack = null;
    isAdvancing = false;
    await playNext();
    return;
  }

  isAdvancing = false;
}

player.on(AudioPlayerStatus.Playing, () => {
  playingSince = Date.now();
  console.log('[AudioPlayer] State: PLAYING audio packets to VC');
});

player.on(AudioPlayerStatus.Idle, () => {
  const durationMs = playingSince ? Date.now() - playingSince : 0;
  playingSince = 0;
  console.log(`[AudioPlayer] State: IDLE (played for ${durationMs}ms)`);

  const finishedTrack = currentTrack;
  currentTrack = null;

  if (finishedTrack && !finishedTrack.isToneTest && durationMs >= 1500) {
    lastGoodTrack = { ...finishedTrack };
    if (loopMode === 'track') {
      queue.unshift({ ...finishedTrack });
    } else if (loopMode === 'queue') {
      queue.push({ ...finishedTrack });
    }
  } else if (finishedTrack && !finishedTrack.isToneTest && durationMs < 1500) {
    console.warn(`[Music] "${finishedTrack.title}" ended too fast (${durationMs}ms) — skipping.`);
  }

  playNext();
});

player.on('error', (err) => {
  console.error('[AudioPlayer Error]:', err);
  if (activeChannel && currentTrack) {
    activeChannel
      .send(`Playback error on **${currentTrack.title}**: \`${err.message.slice(0, 180)}\``)
      .catch(() => {});
  }
  currentTrack = null;
  playNext();
});

async function enqueueSong(query, requestedBy, textChannel = null, options = {}) {
  if (textChannel) activeChannel = textChannel;
  const trimmed = query.trim();

  if (trimmed.toLowerCase() === 'testtone') {
    const track = {
      title: 'Test Audio Tone (440Hz)',
      url: null,
      searchQuery: 'testtone',
      requestedBy,
      playlistName: null,
      isDirectAudio: false,
      isToneTest: true,
      isAutoPlay: false
    };
    queue.push(track);
    if (!currentTrack && !isAdvancing) await playNext();
    return { tracks: [track], playlistName: null };
  }

  if (isDirectAudioUrl(trimmed)) {
    const track = {
      title: decodeURIComponent(trimmed.split('/').pop().split('?')[0]),
      url: trimmed,
      searchQuery: trimmed,
      requestedBy,
      playlistName: null,
      isDirectAudio: true,
      isToneTest: false,
      isAutoPlay: false
    };
    queue.push(track);
    if (!currentTrack && !isAdvancing) await playNext();
    return { tracks: [track], playlistName: null };
  }

  const resolved = await resolveSoundCloudInput(trimmed, requestedBy, options);
  queue.push(...resolved.tracks);
  if (!currentTrack && !isAdvancing) await playNext();
  return resolved;
}

function shuffleQueue() {
  if (queue.length < 2) return queue.length;
  const shuffled = shuffleArray(queue);
  queue.length = 0;
  queue.push(...shuffled);
  return queue.length;
}

function setLoopMode(mode) {
  const normalized = String(mode || '').toLowerCase();
  if (!['off', 'track', 'queue'].includes(normalized)) {
    throw new Error('Loop mode must be "off", "track", or "queue".');
  }
  loopMode = normalized;
  return loopMode;
}

function setAutoPlay(enabled) {
  autoPlay = Boolean(enabled);
  return autoPlay;
}

function skipSong() {
  if (!currentTrack && queue.length === 0) return null;
  const skipped = currentTrack ? currentTrack.title : queue[0].title;
  killActiveProcesses();
  currentTrack = null;
  player.stop(true);
  return skipped;
}

function stopMusic() {
  queue.length = 0;
  currentTrack = null;
  lastGoodTrack = null;
  killActiveProcesses();
  player.stop(true);
}

function getQueueStatus() {
  return {
    current: currentTrack,
    upcoming: [...queue],
    loopMode,
    autoPlay
  };
}

module.exports = {
  enqueueSong,
  skipSong,
  stopMusic,
  shuffleQueue,
  getQueueStatus,
  setLoopMode,
  setAutoPlay
};
