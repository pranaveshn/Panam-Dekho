import React, { useEffect, useState } from 'react';
import { User } from 'lucide-react';

interface UserAvatarProps {
  src?: string | null;
  name?: string | null;
  className?: string;
  fallbackClassName?: string;
  iconSize?: number;
}

/**
 * Renders a user profile photo with no-referrer policy and an initials/icon fallback on load error.
 */
export const UserAvatar: React.FC<UserAvatarProps> = ({
  src,
  name,
  className = 'w-9 h-9 border-2 border-[#121212] shadow-neo-sm object-cover',
  fallbackClassName = 'bg-[#00F0FF] border-2 border-[#121212] shadow-neo-sm flex items-center justify-center font-black text-xs',
  iconSize = 13,
}) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const trimmedSrc = src?.trim();
  if (trimmedSrc && !failed) {
    return (
      <img
        src={trimmedSrc}
        alt={name || 'User'}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={className}
      />
    );
  }

  return (
    <div className={`${className} ${fallbackClassName}`}>
      {name?.trim() ? name.trim().slice(0, 2).toUpperCase() : <User size={iconSize} />}
    </div>
  );
};
