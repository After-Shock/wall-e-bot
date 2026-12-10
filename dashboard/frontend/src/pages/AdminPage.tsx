import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { api } from '../services/api';
import { Shield, Server, Users, Clock, CheckCircle, XCircle, LogOut, CalendarClock, Infinity } from 'lucide-react';
import { confirm } from '@/components/ConfirmDialog';

interface AdminGuild {
  id: string;
  name: string;
  icon: string | null;
  memberCount: number;
  status: 'pending' | 'approved' | 'blacklisted';
  addedAt: string;
  approvedAt: string | null;
  leftAt: string | null;
  addedBy: string | null;
  addedByUsername: string | null;
  expiresAt: string | null;
  permanent: boolean;
}

interface AdminStats {
  totalGuilds: number;
  totalUsers: number;
  pendingGuilds: number;
  expiringSoon: number;
}

const STATUS_STYLES: Record<string, string> = {
  pending: 'bg-yellow-500/20 text-yellow-400',
  approved: 'bg-green-500/20 text-green-400',
  blacklisted: 'bg-red-500/20 text-red-400',
};

function ExpiryBadge({ expiresAt, permanent }: { expiresAt: string | null; permanent: boolean }) {
  if (permanent) {
    return <span className="text-xs px-2 py-0.5 rounded-full bg-green-500/20 text-green-400">Permanent</span>;
  }
  if (!expiresAt) {
    return <span className="text-xs text-discord-light">No expiry set</span>;
  }
  const date = new Date(expiresAt);
  const now = new Date();
  const daysLeft = Math.ceil((date.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  const formatted = date.toLocaleDateString();

  if (date < now) {
    return <span className="text-xs px-2 py-0.5 rounded-full bg-red-500/20 text-red-400">Expired {formatted}</span>;
  }
  if (daysLeft <= 30) {
    return <span className="text-xs px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-400">Expires {formatted}</span>;
  }
  return <span className="text-xs text-discord-light">Expires {formatted}</span>;
}

export default function AdminPage() {
  const { user } = useAuth();

  const ownerIds = (import.meta.env.VITE_BOT_OWNER_ID || '').split(',').map((s: string) => s.trim());
  const isOwner = user && ownerIds.includes(user.id);

  if (!isOwner) {
    return (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="text-center">
          <Shield className="w-16 h-16 text-red-400 mx-auto mb-4" />
          <h1 className="text-2xl font-bold mb-2">Access Denied</h1>
          <p className="text-discord-light">This area is restricted to bot owners only.</p>
        </div>
      </div>
    );
  }

  return <AdminPanel />;
}

// Hooks live here, not in AdminPage, so they never run after its early return
// (rules of hooks) and non-owners never fire the admin queries.
function AdminPanel() {
  const queryClient = useQueryClient();

  const { data: stats } = useQuery<AdminStats>({
    queryKey: ['admin-stats'],
    queryFn: () => api.get('/api/admin/stats').then(r => r.data),
    refetchInterval: 30_000,
  });

  const { data: guilds, isLoading } = useQuery<AdminGuild[]>({
    queryKey: ['admin-guilds'],
    queryFn: () => api.get('/api/admin/guilds').then(r => r.data),
    refetchInterval: 30_000,
  });

  const approve = useMutation({
    mutationFn: (guildId: string) => api.post(`/api/admin/guilds/${guildId}/approve`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-guilds'] });
      queryClient.invalidateQueries({ queryKey: ['admin-stats'] });
    },
  });

  const blacklist = useMutation({
    mutationFn: (guildId: string) => api.post(`/api/admin/guilds/${guildId}/blacklist`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-guilds'] });
      queryClient.invalidateQueries({ queryKey: ['admin-stats'] });
    },
  });

  const leave = useMutation({
    mutationFn: (guildId: string) => api.delete(`/api/admin/guilds/${guildId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-guilds'] }),
  });

  const extend = useMutation({
    mutationFn: (guildId: string) => api.post(`/api/admin/guilds/${guildId}/extend`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-guilds'] });
      queryClient.invalidateQueries({ queryKey: ['admin-stats'] });
    },
  });

  const togglePermanent = useMutation({
    mutationFn: (guildId: string) => api.post(`/api/admin/guilds/${guildId}/permanent`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['admin-guilds'] });
      queryClient.invalidateQueries({ queryKey: ['admin-stats'] });
    },
  });

  return (
    <div className="max-w-6xl mx-auto px-4 py-8 space-y-8">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Shield className="w-8 h-8 text-discord-blurple" />
        <div>
          <h1 className="text-2xl font-bold">Bot Admin Panel</h1>
          <p className="text-discord-light">Manage servers and access control</p>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="card">
          <div className="flex items-center justify-between mb-2">
            <Server className="w-5 h-5 text-discord-blurple" />
          </div>
          <div className="text-3xl font-bold">{stats?.totalGuilds ?? '—'}</div>
          <div className="text-sm text-discord-light">Active Servers</div>
        </div>
        <div className="card">
          <div className="flex items-center justify-between mb-2">
            <Users className="w-5 h-5 text-green-400" />
          </div>
          <div className="text-3xl font-bold">{stats?.totalUsers ?? '—'}</div>
          <div className="text-sm text-discord-light">Tracked Users</div>
        </div>
        <div className="card border border-yellow-500/30">
          <div className="flex items-center justify-between mb-2">
            <Clock className="w-5 h-5 text-yellow-400" />
            {(stats?.pendingGuilds ?? 0) > 0 && (
              <span className="bg-yellow-500 text-black text-xs font-bold px-2 py-0.5 rounded-full">
                {stats!.pendingGuilds} new
              </span>
            )}
          </div>
          <div className="text-3xl font-bold">{stats?.pendingGuilds ?? '—'}</div>
          <div className="text-sm text-discord-light">Pending Approval</div>
        </div>
        <div className="card border border-orange-500/30">
          <div className="flex items-center justify-between mb-2">
            <CalendarClock className="w-5 h-5 text-orange-400" />
            {(stats?.expiringSoon ?? 0) > 0 && (
              <span className="bg-orange-500 text-black text-xs font-bold px-2 py-0.5 rounded-full">
                {stats!.expiringSoon}
              </span>
            )}
          </div>
          <div className="text-3xl font-bold">{stats?.expiringSoon ?? '—'}</div>
          <div className="text-sm text-discord-light">Expiring Soon</div>
        </div>
      </div>

      {/* Guild Table */}
      <div className="card">
        <h2 className="text-xl font-semibold mb-4">All Servers</h2>
        {isLoading ? (
          <div className="flex justify-center py-12">
            <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-discord-blurple" />
          </div>
        ) : !guilds?.length ? (
          <p className="text-discord-light text-center py-8">No servers found</p>
        ) : (
          <div className="space-y-2">
            {guilds.map(guild => (
              <div key={guild.id} className={`bg-discord-darker rounded-lg p-4 flex items-start gap-4 ${guild.status === 'pending' ? 'border border-yellow-500/30' : ''}`}>
                {/* Icon */}
                {guild.icon ? (
                  <img
                    src={`https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`}
                    alt={guild.name}
                    className="w-10 h-10 rounded-full shrink-0 mt-0.5"
                  />
                ) : (
                  <div className="w-10 h-10 rounded-full bg-discord-dark flex items-center justify-center shrink-0 mt-0.5">
                    <Server className="w-5 h-5 text-discord-light" />
                  </div>
                )}

                {/* Info */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold truncate">{guild.name}</span>
                    <span className={`text-xs px-2 py-0.5 rounded-full ${STATUS_STYLES[guild.status] ?? 'bg-discord-dark text-discord-light'}`}>
                      {guild.status}
                    </span>
                    {guild.leftAt && <span className="text-xs bg-discord-dark text-discord-light px-2 py-0.5 rounded-full">left</span>}
                  </div>
                  <div className="text-xs text-discord-light mt-0.5 flex gap-3 flex-wrap">
                    <span>{guild.memberCount.toLocaleString()} members</span>
                    <span>ID: {guild.id}</span>
                    <span>Added {new Date(guild.addedAt).toLocaleDateString()}</span>
                  </div>
                  <div className="text-xs text-discord-light mt-1 flex gap-3 flex-wrap items-center">
                    <span>
                      Added by:{' '}
                      {guild.addedByUsername
                        ? `${guild.addedByUsername} (${guild.addedBy})`
                        : guild.addedBy
                          ? guild.addedBy
                          : 'unknown'}
                    </span>
                    <ExpiryBadge expiresAt={guild.expiresAt} permanent={guild.permanent} />
                  </div>
                </div>

                {/* Actions */}
                {!guild.leftAt && (
                  <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                    {guild.status === 'pending' && (
                      <button
                        onClick={() => approve.mutate(guild.id)}
                        disabled={approve.isPending}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-green-500/20 text-green-400 hover:bg-green-500/30 text-sm transition-colors"
                      >
                        <CheckCircle className="w-4 h-4" />
                        Approve
                      </button>
                    )}
                    {guild.status === 'approved' && !guild.permanent && (
                      <button
                        onClick={() => extend.mutate(guild.id)}
                        disabled={extend.isPending}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-500/20 text-blue-400 hover:bg-blue-500/30 text-sm transition-colors"
                      >
                        <CalendarClock className="w-4 h-4" />
                        Extend 1yr
                      </button>
                    )}
                    {guild.status === 'approved' && (
                      <button
                        onClick={() => togglePermanent.mutate(guild.id)}
                        disabled={togglePermanent.isPending}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm transition-colors ${
                          guild.permanent
                            ? 'bg-purple-500/20 text-purple-400 hover:bg-purple-500/30'
                            : 'bg-discord-dark text-discord-light hover:text-white hover:bg-discord-darker'
                        }`}
                      >
                        <Infinity className="w-4 h-4" />
                        {guild.permanent ? 'Remove Permanent' : 'Set Permanent'}
                      </button>
                    )}
                    {guild.status !== 'blacklisted' && (
                      <button
                        onClick={async () => {
                          if (await confirm({ title: `Blacklist "${guild.name}"?`, description: 'The bot will leave immediately.', confirmText: 'Blacklist' })) {
                            blacklist.mutate(guild.id);
                          }
                        }}
                        disabled={blacklist.isPending}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-500/20 text-red-400 hover:bg-red-500/30 text-sm transition-colors"
                      >
                        <XCircle className="w-4 h-4" />
                        Blacklist
                      </button>
                    )}
                    {guild.status === 'approved' && (
                      <button
                        onClick={async () => {
                          if (await confirm({ title: `Leave "${guild.name}"?`, description: 'The server will stay approved.', confirmText: 'Leave' })) {
                            leave.mutate(guild.id);
                          }
                        }}
                        disabled={leave.isPending}
                        className="p-1.5 rounded-lg text-discord-light hover:text-white hover:bg-discord-dark transition-colors"
                        title="Leave server"
                      >
                        <LogOut className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
