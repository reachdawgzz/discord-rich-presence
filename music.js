const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior
} = require('@discordjs/voice');
const play = require('play-dl');
const ffmpegPath = require('ffmpeg-static');
const { attachAudioPlayer } = require('./voiceStay');

if (ffmpegPath) {
  process.env.FFMPEG_PATH = ffmpegPath;
}

const player = createAudioPlayer({
  behaviors: {
    noSubscriber: NoSubscriberBehavior.Pause
  }
});

attachAudioPlayer(player);

const queue = [];
let currentTrack = null;

async function playNext() {
  if (queue.length === 0) {
    currentTrack = null;
    player.stop();
    return;
  }

  currentTrack = queue.shift();

  try {
    let resource;

    if (currentTrack.isDirectAudio) {
      resource = createAudioResource(currentTrack.url);
    } else {
      const streamInfo = await play.stream(currentTrack.url);
      resource = createAudioResource(streamInfo.stream, {
        inputType: streamInfo.type
      });
    }

    attachAudioPlayer(player);
    player.play(resource);
  } catch (err) {
    console.error('[Music Stream Error]:', err);
    await playNext();
  }
}

player.on(AudioPlayerStatus.Idle, () => {
  playNext();
});

player.on('error', (err) => {
  console.error('[AudioPlayer Error]:', err);
  playNext();
});

async function enqueueSong(query, requestedBy) {
  const trimmed = query.trim();

  // 1. Direct MP3 / OGG / WAV / Discord attachment URL
  if (/^https?:\/\/.+\.(mp3|ogg|wav|m4a|flac)(\?.*)?$/i.test(trimmed)) {
    const track = {
      title: trimmed.split('/').pop().split('?')[0],
      url: trimmed,
      requestedBy,
      isDirectAudio: true
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  // 2. Direct YouTube or SoundCloud URL
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const validated = await play.validate(trimmed);
    if (validated === 'yt_video') {
      const info = await play.video_info(trimmed);
      const track = {
        title: info.video_details.title,
        url: info.video_details.url,
        requestedBy,
        isDirectAudio: false
      };
      queue.push(track);
      if (!currentTrack) await playNext();
      return track;
    }
    if (validated === 'so_track') {
      const info = await play.soundcloud(trimmed);
      const track = {
        title: info.name,
        url: info.url,
        requestedBy,
        isDirectAudio: false
      };
      queue.push(track);
      if (!currentTrack) await playNext();
      return track;
    }
  }

  // 3. Song Name Search (searches SoundCloud first for reliable cloud streaming, then YouTube)
  await play.getFreeClientID().then((clientID) => {
    play.setToken({ soundcloud: { client_id: clientID } });
  }).catch(() => {});

  const scResults = await play.search(trimmed, {
    source: { soundcloud: 'tracks' },
    limit: 1
  }).catch(() => []);

  if (scResults.length > 0) {
    const track = {
      title: scResults[0].name,
      url: scResults[0].url,
      requestedBy,
      isDirectAudio: false
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  const ytResults = await play.search(trimmed, {
    source: { youtube: 'video' },
    limit: 1
  }).catch(() => []);

  if (ytResults.length > 0) {
    const track = {
      title: ytResults[0].title,
      url: ytResults[0].url,
      requestedBy,
      isDirectAudio: false
    };
    queue.push(track);
    if (!currentTrack) await playNext();
    return track;
  }

  throw new Error('Could not find a playable track for that search.');
}

function skipSong() {
  if (!currentTrack) return null;
  const skipped = currentTrack.title;
  player.stop(true);
  return skipped;
}

function stopMusic() {
  queue.length = 0;
  currentTrack = null;
  player.stop(true);
}

function getQueueStatus() {
  return {
    current: currentTrack,
    upcoming: [...queue]
  };
}

module.exports = { enqueueSong, skipSong, stopMusic, getQueueStatus };
