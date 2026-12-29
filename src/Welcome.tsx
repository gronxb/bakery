import React from 'react'
import { Window, useWindowDimensions } from '@bake-native/react'
import storefront from '../assets/welcome.jpg'
import { Account } from './Account'

const loaf =
  'M32 132 C32 90 85 43 147 36 L116 81 C111 90 122 96 129 88 L166 35 L193 36 L164 80 C158 90 171 96 177 87 L210 40 C253 51 281 89 281 132 Q281 151 261 151 H52 Q32 151 32 132Z'

export function Welcome(props: React.ComponentProps<typeof Account>) {
  const { width, height } = useWindowDimensions()
  const wide = width >= 850 && height >= 450
  return (
    <view className="app flex-col">
      <Window.TitleBar />
      <view className="flex-1 min-h-0 flex-row">
        <scroll-view className="flex-1 min-h-0 min-w-0">
          <view className="items-center justify-center p-6" style={{ minHeight: height - 34 }}>
            <view className="w-full max-w-[314px] gap-3">
              <view className="flex-row items-center mb-[26px] gap-[11px]">
                <view className="bg-ink rounded-[9px]">
                  <svg width="32" height="32" viewBox="0 -63 312 312">
                    <path d={loaf} fill="#fff" />
                  </svg>
                </view>
                <text className="text-[21px] font-semibold">Bakery</text>
              </view>
              <text className="text-[26px] font-semibold">Open your workspace</text>
              <text className="text-sm leading-[21px] text-[#6b6b73] mb-3">Sign in with the GitHub account you use for your projects.</text>
              <Account {...props} />
            </view>
          </view>
        </scroll-view>
        {wide && (
          <view className="flex-1 min-w-0 items-center justify-center bg-paper mx-3 mb-3 rounded-2xl overflow-hidden">
            <image
              style={{
                width: Math.min(width * 0.29, height * 0.49, 396),
                height: Math.min(height * 0.48, 400),
              }}
              source={storefront}
              resizeMode="cover"
              alt=""
            />
            <view className="max-w-[338px] w-[88%] items-center">
              <text className="text-[27px] font-semibold text-[#241e1b] text-center">Run issues in parallel.</text>
              <text className="text-[27px] font-semibold text-[#241e1b] text-center">Merge in order.</text>
              <text className="text-center mt-3 text-[#68605b] text-sm leading-[21px]">
                Bakery finds GitHub issues your agents can tackle together and shows which pull requests need
                review.
              </text>
            </view>
          </view>
        )}
      </view>
    </view>
  )
}
