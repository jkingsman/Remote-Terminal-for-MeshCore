import { useState, useCallback, useEffect, useRef } from 'react';
import { api } from '../api';
import {
  getLastMessageTimes,
  setLastMessageTime,
  renameConversationTimeKey,
  getStateKey,
  type ConversationTimes,
} from '../utils/conversationState';
import type { Channel, Contact, Conversation, Message, UnreadCounts } from '../types';
import { takePrefetchOrFetch } from '../prefetch';

type UnreadTrackedConversation = Conversation & { type: 'channel' | 'contact' };

function isUnreadTrackedConversation(
  conversation: Conversation | null
): conversation is UnreadTrackedConversation {
  return conversation?.type === 'channel' || conversation?.type === 'contact';
}

interface UseUnreadCountsResult {
  unreadCounts: Record<string, number>;
  /** Tracks which conversations have unread messages that mention the user */
  mentions: Record<string, boolean>;
  lastMessageTimes: ConversationTimes;
  unreadLastReadAts: Record<string, number | null>;
  /** stateKey -> id of the oldest unread message, for placing the unread divider. */
  firstUnreadIds: Record<string, number | null>;
  recordMessageEvent: (args: {
    msg: Message;
    activeConversation: boolean;
    isNewMessage: boolean;
    hasMention?: boolean;
  }) => void;
  renameConversationState: (oldStateKey: string, newStateKey: string) => void;
  removeConversationState: (stateKey: string) => void;
  markAllRead: () => void;
  refreshUnreads: () => Promise<void>;
}

export function useUnreadCounts(
  channels: Channel[],
  contacts: Contact[],
  activeConversation: Conversation | null
): UseUnreadCountsResult {
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({});
  const [mentions, setMentions] = useState<Record<string, boolean>>({});
  const [lastMessageTimes, setLastMessageTimes] = useState<ConversationTimes>(getLastMessageTimes);
  const [unreadLastReadAts, setUnreadLastReadAts] = useState<Record<string, number | null>>({});
  const [firstUnreadIds, setFirstUnreadIds] = useState<Record<string, number | null>>({});

  // Track active conversation via ref so applyUnreads can filter without
  // destabilizing the callback chain (avoids re-creating fetchUnreads on
  // every conversation switch).
  const activeConvRef = useRef(activeConversation);
  activeConvRef.current = activeConversation;

  // Apply unreads data to state, filtering out the active conversation
  // (the user is already viewing it, so its count should stay at 0).
  const applyUnreads = useCallback((data: UnreadCounts) => {
    const ac = activeConvRef.current;
    const activeKey = isUnreadTrackedConversation(ac) ? getStateKey(ac.type, ac.id) : null;

    if (activeKey) {
      const counts = { ...data.counts };
      const mentionsData = { ...data.mentions };
      delete counts[activeKey];
      delete mentionsData[activeKey];
      setUnreadCounts(counts);
      setMentions(mentionsData);
    } else {
      setUnreadCounts(data.counts);
      setMentions(data.mentions);
    }

    setUnreadLastReadAts(data.last_read_ats);
    setFirstUnreadIds(data.first_unread_ids ?? {});

    if (Object.keys(data.last_message_times).length > 0) {
      for (const [key, ts] of Object.entries(data.last_message_times)) {
        setLastMessageTime(key, ts);
      }
      setLastMessageTimes(getLastMessageTimes());
    }
  }, []);

  // Multiple requests can overlap; ignore older results to prevent UI regressions.
  const requestSequenceRef = useRef(0);

  // Read-only refresh: NEVER mark the active conversation here, otherwise
  // a read-state broadcast would trigger an endless broadcast/refresh loop.
  const fetchUnreads = useCallback(async () => {
    const sequence = ++requestSequenceRef.current;
    try {
      const data = await api.getUnreads();
      if (sequence === requestSequenceRef.current) applyUnreads(data);
    } catch (err) {
      console.error('Failed to fetch unreads:', err);
    }
  }, [applyUnreads]);

  // On mount, consume the prefetched promise (started in index.html before
  // React loaded) or fall back to a fresh fetch.
  // Re-fetch when channel/contact count changes mid-session (new sync, cracker
  // channel created, etc.). Skip only the very first run of this effect; after
  // that, any count change should trigger a refresh, even if the other
  // collection is still empty.
  const channelsLen = channels.length;
  const contactsLen = contacts.length;
  const hasObservedCountsRef = useRef(false);
  useEffect(() => {
    const sequence = ++requestSequenceRef.current;
    takePrefetchOrFetch('unreads', api.getUnreads)
      .then((data) => {
        if (sequence === requestSequenceRef.current) applyUnreads(data);
      })
      .catch((err) => {
        console.error('Failed to fetch unreads:', err);
      });
  }, [applyUnreads]);
  useEffect(() => {
    if (!hasObservedCountsRef.current) {
      hasObservedCountsRef.current = true;
      return;
    }
    fetchUnreads();
  }, [channelsLen, contactsLen, fetchUnreads]);

  // Recover read-state changes missed while the tab was suspended or offline.
  // The WebSocket event provides immediate updates for active sessions.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void fetchUnreads();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchUnreads]);

  // Mobile browsers (notably iOS Safari / home-screen PWAs) may suspend an
  // apparently-open WebSocket. Periodic, read-only reconciliation keeps sidebar
  // badges consistent even if a broadcast is missed. Hidden tabs make no calls.
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void fetchUnreads();
    }, 10000);
    const onPageShow = () => {
      if (document.visibilityState === 'visible') void fetchUnreads();
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [fetchUnreads]);

  // Mark conversation as read when user views it
  // Calls server API to persist read state across devices
  useEffect(() => {
    if (isUnreadTrackedConversation(activeConversation)) {
      const key = getStateKey(activeConversation.type, activeConversation.id);

      // Update local state immediately for responsive UI
      setUnreadCounts((prev) => {
        if (prev[key]) {
          const next = { ...prev };
          delete next[key];
          return next;
        }
        return prev;
      });

      // Also clear mentions for this conversation
      setMentions((prev) => {
        if (prev[key]) {
          const next = { ...prev };
          delete next[key];
          return next;
        }
        return prev;
      });

      // Persist to server (fire-and-forget, errors logged but not blocking)
      if (activeConversation.type === 'channel') {
        api.markChannelRead(activeConversation.id).catch((err) => {
          console.error('Failed to mark channel as read on server:', err);
        });
      } else if (activeConversation.type === 'contact') {
        api.markContactRead(activeConversation.id).catch((err) => {
          console.error('Failed to mark contact as read on server:', err);
        });
      }
    }
  }, [activeConversation]);

  const incrementUnread = useCallback(
    (stateKey: string, messageId: number, hasMention?: boolean) => {
      setUnreadCounts((prev) => ({
        ...prev,
        [stateKey]: (prev[stateKey] || 0) + 1,
      }));
      // Counts move live over the socket, but first_unread_ids only arrives with a
      // full /unreads fetch. Without seeding it here, a conversation that goes from
      // read to unread while the app is open has a count but no boundary, and the
      // divider silently never renders. Only the transition matters: once a
      // boundary exists, later messages are not the *first* unread.
      setFirstUnreadIds((prev) =>
        prev[stateKey] != null ? prev : { ...prev, [stateKey]: messageId }
      );
      if (hasMention) {
        setMentions((prev) => ({
          ...prev,
          [stateKey]: true,
        }));
      }
    },
    []
  );

  const recordMessageEvent = useCallback(
    ({
      msg,
      activeConversation: isActiveConversation,
      isNewMessage,
      hasMention,
    }: {
      msg: Message;
      activeConversation: boolean;
      isNewMessage: boolean;
      hasMention?: boolean;
    }) => {
      let stateKey: string | null = null;
      if (msg.type === 'CHAN' && msg.conversation_key) {
        stateKey = getStateKey('channel', msg.conversation_key);
      } else if (msg.type === 'PRIV' && msg.conversation_key) {
        stateKey = getStateKey('contact', msg.conversation_key);
      }

      if (!stateKey) {
        return;
      }

      const timestamp = msg.received_at || Math.floor(Date.now() / 1000);
      const updated = setLastMessageTime(stateKey, timestamp);
      setLastMessageTimes(updated);

      if (isActiveConversation && !msg.outgoing && isNewMessage) {
        // Persist reads for messages arriving while the conversation is open.
        // This is a write only on new messages, never on refresh broadcasts.
        if (msg.type === 'CHAN' && msg.conversation_key) {
          api.markChannelRead(msg.conversation_key).catch(console.error);
        } else if (msg.type === 'PRIV' && msg.conversation_key) {
          api.markContactRead(msg.conversation_key).catch(console.error);
        }
      } else if (!isActiveConversation && !msg.outgoing && isNewMessage) {
        incrementUnread(stateKey, msg.id, hasMention);
      }
    },
    [incrementUnread]
  );

  const renameConversationState = useCallback((oldStateKey: string, newStateKey: string) => {
    if (oldStateKey === newStateKey) return;

    setUnreadCounts((prev) => {
      if (!(oldStateKey in prev)) return prev;
      const next = { ...prev };
      next[newStateKey] = (next[newStateKey] || 0) + next[oldStateKey];
      delete next[oldStateKey];
      return next;
    });

    setMentions((prev) => {
      if (!(oldStateKey in prev)) return prev;
      const next = { ...prev };
      next[newStateKey] = next[newStateKey] || next[oldStateKey];
      delete next[oldStateKey];
      return next;
    });

    setFirstUnreadIds((prev) => {
      if (!(oldStateKey in prev)) return prev;
      const next = { ...prev };
      next[newStateKey] = next[newStateKey] ?? next[oldStateKey];
      delete next[oldStateKey];
      return next;
    });

    setLastMessageTimes(renameConversationTimeKey(oldStateKey, newStateKey));
  }, []);

  const removeConversationState = useCallback((stateKey: string) => {
    setUnreadCounts((prev) => {
      if (!(stateKey in prev)) return prev;
      const next = { ...prev };
      delete next[stateKey];
      return next;
    });
    setMentions((prev) => {
      if (!(stateKey in prev)) return prev;
      const next = { ...prev };
      delete next[stateKey];
      return next;
    });
    setFirstUnreadIds((prev) => {
      if (!(stateKey in prev)) return prev;
      const next = { ...prev };
      delete next[stateKey];
      return next;
    });
    setUnreadLastReadAts((prev) => {
      if (!(stateKey in prev)) return prev;
      const next = { ...prev };
      delete next[stateKey];
      return next;
    });
  }, []);

  // Mark all conversations as read
  // Calls single bulk API endpoint to persist read state
  const markAllRead = useCallback(() => {
    // Update local state immediately
    setUnreadCounts({});
    setMentions({});
    setUnreadLastReadAts({});
    setFirstUnreadIds({});

    // Persist to server with single bulk request
    api.markAllRead().catch((err) => {
      console.error('Failed to mark all as read on server:', err);
    });
  }, []);

  return {
    unreadCounts,
    mentions,
    lastMessageTimes,
    unreadLastReadAts,
    firstUnreadIds,
    recordMessageEvent,
    renameConversationState,
    removeConversationState,
    markAllRead,
    refreshUnreads: fetchUnreads,
  };
}
